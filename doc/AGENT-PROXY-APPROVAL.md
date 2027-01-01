# Durable Board approval for a fixed agent proxy change

An assigned, run-bound agent creates a request with `POST /api/agent-proxy-approvals`, naming its company, current task and target agent. In a company with one active Board member, Paperclip addresses that member automatically. Otherwise the caller supplies `approverUserId` for one active member. Creation returns a stable `/agent-proxy-approvals/:id` browser link and applies no configuration change. No CLI challenge or Board API key is created.

The pending request stores the target's company, agent name, adapter type, action version and HMAC configuration revision. It has no idle expiry. The creator can inspect status through `GET /api/agent-proxy-approvals/:id` or revoke through `POST /api/agent-proxy-approvals/:id/revoke`. These responses include a configuration-unchanged boolean and no environment values or credentials.

The addressed member opens the link with an existing Board browser session. A click on Approve rechecks membership, target identity, action version and complete configuration revision under transaction locks. The server sets exactly `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy` and `https_proxy` to the fixed local proxy address, preserving other environment entries and adapter fields. The update, configuration revision, audit entry and approval result commit together. Repeated approval returns the stored result without another update. A revoked or stale request cannot apply; create a new request after a legitimate configuration edit.

This path never grants agent keys Board mutation authority and does not change the normal agent PATCH authorization. Test it with a disposable agent and Board session before deployment. Keep the real target unchanged until the addressed person clicks Approve.
