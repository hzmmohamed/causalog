---
"@causalog/alchemy": minor
---

`CausalogAws.alarms(model, { notify?, age?, deadLetters? })` declares six CloudWatch alarms on a model's wake queues,
two per class. `<Model>Wake<CLASS>Age` fires when the queue's oldest message has been over its age limit two minutes
in a row (1 minute for INTERACTIVE and NEAR, 3 minutes for ANALYTIC); `<Model>Wake<CLASS>DeadLetters` fires on 1
message or more in its dead-letter queue. Both limits can be set per class. SQS reports the age once a minute, so an
age limit under a minute is refused while the stack is built. Missing data is not breaching, and `notify` is each
alarm's action when it fires and when it clears. `WakeAlarms` and `AwsAlarmsOptions` are the new types.
