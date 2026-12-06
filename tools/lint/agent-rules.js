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

/** @typedef {Parameters<import('oxlint/plugins-dev').RuleTester['run']>[1]} Rule */
/** @typedef {Parameters<NonNullable<ReturnType<Extract<Rule, { create: unknown }>['create']>['CallExpression']>>[0]} CallExpression */
/** @typedef {CallExpression['callee'] | CallExpression['arguments'][number]} Node */

/**
 * The name a call chain starts from: `test` in test.skipIf(x)('…', fn, 1).
 * @param {Node} node
 * @returns {string | undefined}
 */
function rootName(node) {
  if (node.type === 'Identifier') return node.name
  if (node.type === 'MemberExpression') return rootName(node.object)
  if (node.type === 'CallExpression') return rootName(node.callee)
  return undefined
}

/** @param {Node} node */
const isBudget = (node) => node.type === 'Identifier' && node.name === 'SLOW_TEST_MS'

/** @type {{ meta: { name: string }, rules: Record<string, Rule> }} */
const plugin = {
  meta: { name: 'agent' },
  rules: {
    // Tests timed out on a slow runner or a busy machine, and seven commits
    // raised one test's limit each (65ee2b4, 9dcda6e, 591d452, 80deac4…): the
    // next slow test failed instead.
    'test-time-limit': {
      meta: { type: 'problem', docs: { description: 'Slow tests share one time budget, SLOW_TEST_MS' } },
      create(context) {
        const message =
          "Don't give a test its own time limit: a slow machine is slow for every test. Pass SLOW_TEST_MS from test/helpers.ts, or call setDefaultTimeout(SLOW_TEST_MS) in a file where every test is slow."
        return {
          CallExpression(node) {
            const name = rootName(node.callee)
            const [first, , third] = node.arguments
            const limit = name === 'setDefaultTimeout' ? first : name === 'test' || name === 'it' ? third : undefined
            if (limit && !isBudget(limit)) context.report({ node: limit, message })
          },
        }
      },
    },
  },
}

export default plugin
