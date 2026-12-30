import { createHash } from 'node:crypto'
import ts from 'typescript'

// Only the setup command needs a parser. Never execute the remote script on the server.
export function findSdkFingerprint(script: string) {
  if (!script.includes('X-Joy-Logout-Mode')) return
  const source = ts.createSourceFile(
    'joy-sso.js',
    script,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  )
  const names = new Set<string>()
  const functions: ts.FunctionDeclaration[] = []
  function inspect(node: ts.Node) {
    if (ts.isFunctionDeclaration(node)) functions.push(node)
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(source) === 'init' &&
      ts.isIdentifier(node.initializer)
    )
      names.add(node.initializer.text)
    ts.forEachChild(node, inspect)
  }
  inspect(source)
  // Match the public init export without depending on the minifier's function name.
  const candidates = functions.filter((fn) => fn.name && names.has(fn.name.text))
  if (candidates.length !== 1) return
  const init = candidates[0]!.getText(source)
  if (
    !['autoLogin', 'setCsrfHeaders', 'selectAccount', 'logoutMode', 'complete'].every((key) =>
      init.includes(key),
    )
  )
    return
  return createHash('sha256').update(init).digest('hex')
}
