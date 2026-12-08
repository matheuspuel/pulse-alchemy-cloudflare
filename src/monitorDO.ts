import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Alchemy from 'alchemy'
import { Array, DateTime, Duration, Effect, Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Slack } from './slack'
import { CheckResult } from './types/Check'
import { Incident } from './types/Incident'
import { MonitorState } from './types/Monitor'

export class MonitorDORpc extends RpcGroup.make(
  Rpc.make('getState', { success: MonitorState }),
  Rpc.make('getIncidents', { success: Schema.Array(Incident) }),
  Rpc.make('recordResult', {
    payload: Schema.Struct({
      result: CheckResult,
      monitorId: Schema.String,
      monitorUrl: Schema.String,
    }),
  }),
) {}

export default class MonitorDO extends Cloudflare.RpcDurableObject<MonitorDO>()(
  'MonitorDO',
  { schema: MonitorDORpc },
  Effect.gen(function* () {
    const durableState = yield* Cloudflare.DurableObjectState
    const stateStore = yield* StateStore
    const incidentStore = yield* IncidentStore
    const slack = yield* Slack
    return Effect.gen(function* () {
      const onNotification = yield* Alchemy.makeCallback(
        'notification',
        Effect.fn(function* (notification: {
          status: string
          monitorId: string
          monitorUrl: string
        }) {
          yield* slack.send(
            `Monitor ${notification.monitorId} (${notification.monitorUrl}) is ${notification.status}`,
          )
        }, Effect.orDie),
      )
      const onStale = yield* Alchemy.makeCallback(
        'stale',
        Effect.fn(
          function* () {
            yield* Effect.log(`Monitor stale`)
            yield* stateStore.update(_ => ({ ..._, stale: true }))
          },
          Effect.catchTags({ SchemaError: Effect.die }),
        ),
      )
      return MonitorDORpc.toLayer({
        getState: () =>
          stateStore.get().pipe(Effect.catchTags({ SchemaError: Effect.die })),
        getIncidents: () =>
          incidentStore
            .get()
            .pipe(Effect.catchTags({ SchemaError: Effect.die })),
        recordResult: ({ result, monitorId, monitorUrl }) =>
          Effect.gen(function* () {
            const state = yield* stateStore.get()
            const outcome = step({
              state,
              check: result,
              options: { failuresToDown: 3 },
            })
            if (!outcome.applied) return
            yield* stateStore.set(outcome.state)
            if (outcome.transition === 'down') {
              yield* incidentStore.openIncident(result)
            } else if (outcome.transition === 'up') {
              yield* incidentStore.closeIncident(result)
            }
            if (outcome.transition) {
              yield* onNotification.schedule(
                DateTime.formatIso(result.scheduledTime),
                {
                  payload: {
                    status: outcome.transition,
                    monitorId,
                    monitorUrl,
                  },
                  after: 0,
                },
              )
            }
            yield* onStale.schedule('stale', {
              payload: null,
              after: Duration.times(result.interval, 3),
            })
          }).pipe(
            _ => durableState.storage.transaction(_),
            Effect.catchTags({
              DurableObjectStorageError: Effect.die,
              CallbackError: Effect.die,
              SchemaError: Effect.die,
            }),
          ),
      })
    }).pipe(Effect.provide(Cloudflare.DurableObjectCallbacks))
  }).pipe(Effect.provide(Slack.Default)),
) {}

export const step = (args: {
  state: MonitorState
  check: CheckResult
  options: { failuresToDown: number }
}): {
  applied: boolean
  transition: 'down' | 'up' | null
  state: MonitorState
} => {
  if (
    args.state.lastSchedule &&
    args.check.scheduledTime <= args.state.lastSchedule
  ) {
    return {
      applied: false,
      transition: null,
      state: args.state,
    }
  }
  const failures = args.check.ok ? 0 : args.state.failures + 1
  const status =
    failures >= args.options.failuresToDown
      ? 'down'
      : args.state.status === 'unknown' && !args.check.ok
        ? 'unknown'
        : 'up'
  return {
    applied: true,
    transition:
      status !== args.state.status && status !== 'unknown' ? status : null,
    state: {
      status,
      failures,
      lastSchedule: DateTime.toUtc(args.check.scheduledTime),
      lastCheckedAt: DateTime.toUtc(args.check.checkedAt),
      lastLatency: args.check.ok ? args.check.latency : args.state.lastLatency,
      stale: false,
    },
  }
}

const StateStore = Effect.gen(function* () {
  const durableState = yield* Cloudflare.DurableObjectState
  const get = Effect.fn('MonitorDO.StateStore.get')(function* () {
    const data = yield* durableState.storage.get('state')
    if (!data) return MonitorState.initial
    return yield* Schema.decodeUnknownEffect(Schema.toCodecJson(MonitorState))(
      data,
    )
  })
  const set = Effect.fn('MonitorDO.StateStore.set')(function* (
    state: MonitorState,
  ) {
    const data = yield* Schema.encodeEffect(Schema.toCodecJson(MonitorState))(
      state,
    )
    yield* durableState.storage.put('state', data)
  })
  const update = Effect.fn(function* (
    fn: (state: MonitorState) => MonitorState,
  ) {
    yield* set(fn(yield* get()))
  })
  return { get, set, update }
})

const IncidentStore = Effect.gen(function* () {
  const durableState = yield* Cloudflare.DurableObjectState
  const get = Effect.fn('MonitorDO.IncidentStore.get')(function* () {
    const data = yield* durableState.storage.get('incidents')
    if (!data) return []
    return yield* Schema.decodeUnknownEffect(
      Schema.toCodecJson(Schema.Array(Incident)),
    )(data)
  })
  const set = Effect.fn('MonitorDO.IncidentStore.set')(function* (
    incidents: readonly Incident[],
  ) {
    const data = yield* Schema.encodeEffect(
      Schema.toCodecJson(Schema.Array(Incident)),
    )(incidents)
    yield* durableState.storage.put('incidents', data)
  })
  const update = Effect.fn(function* (
    fn: (incidents: readonly Incident[]) => readonly Incident[],
  ) {
    yield* set(fn(yield* get()))
  })
  const openIncident = Effect.fn('MonitorDO.IncidentStore.openIncident')(
    function* (result: CheckResult) {
      yield* update(_ => [
        ..._,
        { startedAt: result.scheduledTime, endedAt: null },
      ])
    },
  )
  const closeIncident = Effect.fn('MonitorDO.IncidentStore.closeIncident')(
    function* (result: CheckResult) {
      const incidents = yield* get()
      if (Array.isReadonlyArrayNonEmpty(incidents)) {
        yield* set(
          Array.modifyLastNonEmpty(incidents, _ => ({
            ..._,
            endedAt: result.scheduledTime,
          })),
        )
      }
    },
  )
  return { get, set, update, openIncident, closeIncident }
})
