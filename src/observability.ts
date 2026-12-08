import * as Axiom from '@alchemy.run/axiom'
import * as Alchemy from 'alchemy'
import * as AdoptPolicy from 'alchemy/AdoptPolicy'
import * as RemovalPolicy from 'alchemy/RemovalPolicy'
import { Config, Effect } from 'effect'

export const Traces = Axiom.Dataset('Traces', {
  name: 'pulse-traces',
  kind: 'otel:traces:v1',
}).pipe(AdoptPolicy.adopt(), RemovalPolicy.retain())

export const Logs = Axiom.Dataset('Logs', {
  name: 'pulse-logs',
  kind: 'otel:logs:v1',
}).pipe(AdoptPolicy.adopt(), RemovalPolicy.retain())

export const Ingest = Axiom.ApiToken('Ingest', {
  name: 'pulse-ingest',
  datasetCapabilities: {
    'pulse-traces': { ingest: ['create'] },
    'pulse-logs': { ingest: ['create'] },
  },
})

export const OperationsAlerting = Effect.gen(function* () {
  const stack = yield* Alchemy.Stack
  const slack = yield* Axiom.Notifier('ops-slack', {
    name: 'ops-channel',
    properties: {
      slack: { slackUrl: yield* Config.String('SLACK_WEBHOOK_URL') },
    },
  })

  yield* Axiom.Monitor('panics', {
    name: 'Service panic',
    type: 'MatchEvent',
    aplQuery: `['pulse-traces']
| where ['resource.custom']['alchemy.stage'] == "${stack.stage}"
| where isnotempty(column_ifexists("error", ""))`,
    intervalMinutes: 1,
    rangeMinutes: 1,
    notifierIds: [slack.id],
  })
})
