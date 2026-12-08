import { Config, Context, Effect, Layer, Redacted } from 'effect'
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from 'effect/http'

export class Slack extends Context.Service<
  Slack,
  {
    send: (text: string) => Effect.Effect<void, HttpClientError.HttpClientError>
  }
>()('Slack') {
  static Default = Layer.effect(
    Slack,
    Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.timeout('10 seconds'),
      )
      return {
        send: Effect.fn(
          function* (text) {
            const webhookUrl = yield* Config.Redacted('SLACK_WEBHOOK_URL')
            const request = yield* HttpClientRequest.post(
              Redacted.value(webhookUrl),
            ).pipe(HttpClientRequest.bodyJson({ text }))
            yield* client.execute(request).pipe(
              Effect.flatMap(HttpClientResponse.filterStatusOk),
              // Slack webhook credentials are embedded in the URL path.
              Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            )
          },
          Effect.catchTags({
            ConfigError: Effect.die,
            HttpBodyError: Effect.die,
          }),
        ),
      }
    }),
  )
}
