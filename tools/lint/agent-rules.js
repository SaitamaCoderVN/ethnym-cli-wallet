// ethnym's own lint rules, as an oxlint JS plugin (.oxlintrc.json "jsPlugins";
// rules are "agent/<name>"). A rule is for a mistake made twice: its message
// says what to do instead, and where. Each rule has tests in
// agent-rules.test.ts. JS plugins see syntax only, not types.
//
// Template:
//
//   'no-direct-rpc': {
//     meta: { type: 'problem', docs: { description: 'Layers call src/lib, not the RPC' } },
//     create(context) {
//       return {
//         CallExpression(node) {
//           if (node.callee.type === 'Identifier' && node.callee.name === 'createPublicClient') {
//             context.report({ node, message: 'Use connect() from src/lib/network.ts instead of creating a client.' })
//           }
//         },
//       }
//     },
//   },

export default {
  meta: { name: 'agent' },
  rules: {},
}
