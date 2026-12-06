// For the tests: the plugin's shape. agent-rules.js is plain JS, as oxlint loads it.
declare const plugin: { meta: { name: string }; rules: Record<string, unknown> }
export default plugin
