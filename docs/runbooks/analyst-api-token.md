# Runbook: create and rotate the analyst-api bearer token

## Why this runbook exists

analyst-api rejects every metric request that does not carry a valid `Authorization: Bearer <token>` header ([ADR 0011](../adr/0011-analyst-api-bearer-token.md)). The token lives in a Kubernetes Secret that a person creates. It is not in git and not in the Helm values. The pod does not start if the Secret or the key is missing.

## Create the token for the first time

Run this in the `analytics` namespace. Do not write the token to a file, and do not paste it into chat or a ticket.

```bash
kubectl -n analytics create secret generic analyst-api-token \
  --from-literal=token="$(openssl rand -hex 32)"
```

`openssl rand -hex 32` produces 64 characters, above the 32-character minimum enforced by `loadConfig`.

Then deploy the chart. The pod reads the token at startup through `secretKeyRef`.

## Rotate the token (zero-downtime)

1. Read the current active token and stage it under `previous-token` alongside the newly generated token under `token` in the Secret:

   ```bash
   OLD_TOKEN="$(kubectl -n analytics get secret analyst-api-token -o jsonpath='{.data.token}' | base64 -d)"
   kubectl -n analytics create secret generic analyst-api-token \
     --from-literal=token="$(openssl rand -hex 32)" \
     --from-literal=previous-token="$OLD_TOKEN" \
     --dry-run=client -o yaml | kubectl apply -f -
   ```

2. Restart the rollout so pods accept both `token` and `previous-token`:

   ```bash
   kubectl -n analytics rollout restart deployment/analyst-api
   kubectl -n analytics rollout status deployment/analyst-api
   ```

3. Update clients to the new `token`, then remove `previous-token` from the Secret and run one more rollout restart so the retired token is revoked cleanly.

## When something goes wrong

| Symptom | Cause | Action |
|---|---|---|
| Pod is in `CreateContainerConfigError` | The Secret or key does not exist | Create the Secret with the correct name and key (see the `auth` section in `charts/analyst-api/values.yaml`) |
| Pod is in `CrashLoopBackOff`, log shows `invalid configuration: ANALYST_API_TOKEN` | Token is shorter than 32 characters or empty | Generate a 64-character token with the command above |
| Client gets 401 after rotation | Client still uses the old token | Update the client. Do not change the server side |

## Don't do

- Do not put the token in `deploy/envs/*/analyst-api.values.yaml`. The chart has no place for it, and git keeps the history.
- Do not disable the token check to "unblock" traffic. Failing closed is intentional.
- Do not log the token. A rejected token string must not be echoed back either.
