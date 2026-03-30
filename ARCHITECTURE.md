# Architecture

<!--
  Describe your agent's architecture here. This document is part of your submission
  and will be used in evaluation. Cover the following:

  1. **Design overview** — How does your agent work? What's the high-level flow?
  2. **Dependency resolution** — How does your agent handle endpoints that need data
     from other endpoints (e.g., fetching an ID before calling a detail endpoint)?
  3. **Avoiding false negatives** — How does your agent minimize misclassifying valid
     endpoints as invalid due to its own mistakes (bad params, missing body, etc.)?
  4. **Classification logic** — How does your agent decide between valid, invalid_endpoint,
     insufficient_scopes, and error?
  5. **Tradeoffs** — What tradeoffs did you make? What would you improve with more time?
  6. **Architecture pattern** — Why did you choose your particular pattern (single agent,
     multi-agent, orchestrator, etc.)? What are the pros and cons?
-->

ARCHITECTURE SUBMISSION - MOHD SAHIL SIDIQUI

The agent connects to Composio tools (like Email) and does what you ask, one step at a time. If a step needs something from a previous step, it makes sure to get that first. It checks if each endpoint works, needs permission, doesn't exist, or hit an error, and reports back clearly.

Here is the High Level design of how the things are expected to wowrk-
![High Level Design diagram](HLD.png)

The agent uses bootstrap functions to fetch any required real data (like IDs) before trying each endpoint. This prevents failures from missing data and makes sure endpoints are tested with valid values whenever possible. We can say it to call the function before it is run with real values , getting ready for the real execution so that it can point out any possible issues with the endpoints , data body etc .

We first get any needed real values (like IDs) by calling helper endpoints before testing. Then we make requests using each endpoint’s definition, building the body or query as needed. For email, we look at each attribute. If a test can’t run because of a missing dependency, we mark it as skipped or failed based on what went wrong (depFailure). This helps us tell when an endpoint is broken versus when we just didn’t set things up right.

Successful calls are classified purely from HTTP status; skipped calls inherit the best-known dependency outcome (depFailure) so permission and “not found” cases stay distinct from generic errors.

More connections to differrent platforms will be added over time , such as Calendar implementation, sending messgages , using it to create tasks and organise them automatically etc.

This agent focuses on single line endpoint testing so , flexibility for multiple connections is traded with direct matching to the endpoint and clarity.
