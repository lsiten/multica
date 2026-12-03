# Authentication

Check `multica version` and start with the scoped read the user requested. Keep
the existing profile when it works. If identity or deployment is ambiguous,
confirm the profile and inspect only the fields you need. The `app_url` value in
`multica config show` identifies the deployment's web base. Filter local command
output before sharing it because some builds expose credential material.

For an independent session without a valid login, use the supported sign-in
flow for the deployment:

```bash
multica setup self-host --server-url <SERVER_URL> --app-url <APP_URL>
```

The browser flow stores the credential in the CLI profile. A managed runtime
uses its injected task identity. If the scoped read fails, preserve the runtime
boundary and report the capability or authentication gap.
