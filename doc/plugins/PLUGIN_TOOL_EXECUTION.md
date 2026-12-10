# Calling a plugin tool from an agent run

An agent can call a plugin tool through `POST /api/plugins/tools/execute` when its
runtime does not expose the tool directly. The request uses the run's agent,
company, and run IDs. Set `projectId` to the task's project ID, or to JSON `null`
when the task has no project. The run must be active, and the agent's tool profile
must allow the plugin tool. A tool omitted from `GET /api/plugins/tools` is not
available to that agent through the execute endpoint either.

For example, the following sends an `agenzia.registro-valutazioni` verdict from
the current Paperclip run. Replace the task, verdict, and criteria with the
verified values. `jq` preserves JSON `null`; do not pass an unrelated project ID.

```bash
paperclip_api_base="${PAPERCLIP_API_URL%/}"
paperclip_api_base="${paperclip_api_base%/api}"
jq -n \
  --arg agentId "$PAPERCLIP_AGENT_ID" \
  --arg runId "$PAPERCLIP_RUN_ID" \
  --arg companyId "$PAPERCLIP_COMPANY_ID" \
  '{
    tool: "agenzia.registro-valutazioni:registra_valutazione",
    parameters: {
      task: "AGE-8175",
      valutazione: "OK",
      motivazione: "Criteri verificati",
      criteri: [
        {criterio: "Testo esatto del primo criterio", esito: "OK", prova: "Comando o riferimento verificabile"}
      ]
    },
    runContext: {agentId: $agentId, runId: $runId, companyId: $companyId, projectId: null}
  }' |
  curl --fail-with-body --silent --show-error \
    -H "Authorization: Bearer $PAPERCLIP_API_KEY" \
    -H 'Content-Type: application/json' \
    --data-binary @- "$paperclip_api_base/api/plugins/tools/execute"
```

The result contains the plugin's verdict event ID. A `403` with
`deny_default` means the agent's active tool profile does not allow the tool;
the profile must be updated before retrying. Other `403` responses can indicate
that the agent, run, company, or project context does not match the stored run.
