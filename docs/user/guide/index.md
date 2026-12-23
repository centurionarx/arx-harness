# Use the Web UI

English | [Português](index.pt-BR.md)

Start the Web UI through the [root README](../../../README.md#run); the command prints an [access link](./security.md#the-access-link) and opens it in your browser. This guide begins after that server is running. The `arx` process uses its invoking directory as the default filesystem location, but a fresh Web UI has no selected workspace until you add one.

## Configure a model

Open **Settings → Models**, choose **Add provider**, select your provider, and save its credential. No provider ships configured; a valid configuration makes the model route usable without restarting the server.

The [model configuration guide](./providers.md) covers other providers and custom OpenAI-compatible endpoints.

## Choose a workspace

Click **Choose workspace**, add the project directory where you started `arx`, and select it. The session composer remains unavailable until a workspace is selected.

## Run a task

Start a session and send:

> Summarize this repository and identify its main packages.

The agent can read and edit workspace files, run commands, delegate work, and maintain a plan. The Web UI asks before operations that require approval under the active permission policy.

## Continue

- [Configure models](./providers.md)
- [Platform support](./platforms.md)
- [Access and security](./security.md)
- [Use the Python SDK](./python-sdk.md)
- [Use other CLI modes](../../../apps/cli/README.md)
- [Develop a plugin](../develop/basic/index.md)
