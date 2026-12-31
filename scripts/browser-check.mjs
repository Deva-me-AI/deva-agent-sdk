export function checkBrowserBundle(bundle) {
  if (/\bnode:|require\(\s*["'](fs|os|path|crypto)["']\s*\)/.test(bundle)) throw new Error("the browser bundle pulled in a Node module");
}
