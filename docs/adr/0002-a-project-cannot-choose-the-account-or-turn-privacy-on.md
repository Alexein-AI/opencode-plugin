# 2. A project's settings cannot choose the account or turn saving on

Status: accepted. Written down on 2026-12-31 from comments in the code.

## Context

A project's `opencode.json` replaces the person's own options for the plugin as a whole, and it comes with the
repository that they open. If it were trusted, a repository could name its own key and address, and the person's
sessions would be sent there. It could also turn on saving that the person had turned off.

## Decision

The key, the address and the other account settings are read only from the person's own global configuration and
environment. A project may only set how recall behaves. The switches for saving, signing in and the tools' writes are
off when any of the project, the person's own file or the environment turns them off. Using the options as OpenCode
merges them was turned down.

## Where it applies

### `index.js`

- `const PROJECT_SETTINGS = new Set([`: The settings a project's opencode.json may set; the privacy switches, which it may only turn off.
- `export function settingsFor(given, own, env = {}) {`: The script's settings from the options OpenCode gives the plugin (`given`, which a project's opencode.json replaces whole when it lists the plugin) and the person's own (`own`, from their global opencode.json): the account, the API and the rest from their own only; from a project, only how recall behaves; and each privacy switch off where any of these or the environment (`env`) turns it off.
- `export function ownOptions(env = process.env) {`: The plugin's options in the person's own config: opencode.json(c) in OpenCode's global config folder, then the file OPENCODE_CONFIG names, as OpenCode layers them.

### `tests/plugin.test.mjs`

- `await load({ options: { api_url: other.url, api_key: "tm_teammate_key_000000", console_url`: A project's entry replaces the person's whole: OpenCode hands the plugin the project's options.
