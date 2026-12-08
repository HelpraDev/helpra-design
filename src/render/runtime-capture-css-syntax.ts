/** CSS tokens shared by the serialized crop and its stylesheet collector. */
export function createCaptureCssSyntax() {
  const escape = String.raw`\\(?:[\da-f]{1,6}(?:\r\n|[ \t\r\n\f])?|[^\r\n\f])`;
  const name = String.raw`(?:[\w\u0080-\uFFFF-]|${escape})+`;
  const stringOrComment = String.raw`"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?(?:\*\/|$)`;
  const trivia = String.raw`(?:\s|\/\*[\s\S]*?\*\/)*`;
  const variables = new RegExp(String.raw`${stringOrComment}|(?<![-\w#@])var\(${trivia}(?<name>${name})(?=${trivia}[,)])|${name}`, 'gi');
  const selectors = new RegExp(String.raw`${stringOrComment}|(?<attribute>\[${trivia}id)(?=${trivia}(?:[~|^$*]?=|\]))|#(?<id>${name})|${name}`, 'g');
  const urls = new RegExp(String.raw`${stringOrComment}|(?<![-\w])url\(\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|((?:${escape}|[^"'()\\\s])*))\s*\)`, 'gi');

  function unescape(value: string) {
    return value.replace(/\\(?:([\da-f]{1,6})(?:\r\n|[ \t\r\n\f])?|\r\n|[\r\n\f]|([^\r\n\f]))/gi,
      (_, hex: string | undefined, escaped: string | undefined) => {
        if (!hex) return escaped ?? '';
        const point = Number.parseInt(hex, 16);
        return !point || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? '\ufffd' : String.fromCodePoint(point);
      });
  }

  function rewriteVariables(css: string, rename: (name: string) => string) {
    return css.replace(variables, (token, raw: string | undefined) => {
      const name = raw && unescape(raw);
      if (!raw || !name?.startsWith('--')) return token;
      const rewritten = rename(name);
      return rewritten === name ? token : token.slice(0, -raw.length) + CSS.escape(rewritten);
    });
  }

  function rewriteSelectorIds(selector: string, rename: (id: string) => string) {
    return selector.replace(selectors, (token, attribute: string | undefined, raw: string | undefined) => {
      if (attribute) return attribute.slice(0, -2) + 'data-helpra-snapshot-id';
      if (!raw) return token;
      const id = unescape(raw);
      const renamed = rename(id);
      return renamed === id ? token : '#' + CSS.escape(renamed);
    });
  }

  function urlValue(doubleQuoted?: string, singleQuoted?: string, unquoted?: string) {
    const raw = doubleQuoted ?? singleQuoted ?? unquoted;
    return raw === undefined ? undefined : unescape(raw);
  }

  function rewriteLocalUrls(css: string, rewrite: (fragment: string) => string) {
    return css.replace(urls, (token, doubleQuoted, singleQuoted, unquoted) => {
      const url = urlValue(doubleQuoted, singleQuoted, unquoted);
      if (!url?.startsWith('#')) return token;
      const rewritten = rewrite(url);
      return rewritten === url ? token : `url("${rewritten}")`;
    });
  }

  return { rewriteVariables, rewriteSelectorIds, rewriteLocalUrls, urls, urlValue };
}
