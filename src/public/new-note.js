// 新建笔记：先写标题，路径跟着标题生成。
//
// 标题框只是正文的一个入口：真正写进文件的是正文里的标题——普通笔记是第一行的
// `# 标题`，带 frontmatter 的（研究项目）是 `title:` 字段。两边互相同步，所以草稿、
// 保存、恢复都只认正文，不需要另外拼接。路径在用户亲手改过之前一直跟着标题走。
(() => {
  const form = document.querySelector('[data-editor-form]');
  const titleInput = form?.querySelector('[data-note-title]');
  const body = form?.querySelector('[name="body"]');
  const pathInput = form?.querySelector('[name="path"]');
  const autoPath = form?.querySelector('[name="autoPath"]');
  if (!form || !titleInput || !body || !pathInput) return;

  const FRONTMATTER = /^---(\r?\n)([\s\S]*?)(?<=\n)---(?:\r?\n|$)/;
  const BLOCK_SCALAR = /^([>|](?:[1-9][+-]?|[+-][1-9]?)?|[1-9][>|][+-]?)(?:[ \t]+#.*)?$/;
  const YAML_ESCAPES = {
    '0': '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f',
    r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\u0085',
    _: '\u00a0', L: '\u2028', P: '\u2029', '\n': ''
  };
  const HEADING = /^#[ \t]+(.*)$/;
  // YAML 的分隔空白不包含中文全角空格和不换行空格。
  const PLAIN_COMMENT = /(?:^|(?<=[ \t\n]))#.*/s;
  const TITLE_PROPERTIES = /^(?:(?:!!str|&[^\s,[\]{}]+)[ \t]+)+/;
  const QUOTED_TITLE = /^("((?:[^"\\]|\\.)*)"|'(?:[^']|'')*')([ \t\n]+#.*)?$/s;

  function titleField(block) {
    let field;
    let blockIndent;
    for (const line of block.matchAll(/([^\n]*)\n/g)) {
      let value = line[1];
      if (!field) {
        if (!/^title:(?:[ \t]|\r?$)/.test(value)) continue;
        field = { start: line.index, end: 0, lines: [], valueAt: -1 };
        value = value.slice('title:'.length);
      } else {
        // 只有后面还跟着缩进行时，空行才属于标题。字段之间的分隔行原样保留。
        if (!value.trim()) continue;
        if (!/^[ \t]/.test(value)) break;
        if (blockIndent !== undefined) {
          // 块标量缩进不足时已经结束，后面的 YAML 注释要留在原处。
          const indent = value.match(/^ */)[0].length;
          blockIndent ||= indent;
          if (indent < blockIndent) break;
        }
      }
      let part = value.replace(/^[ \t]+|[ \t\r]+$/g, '');
      if (blockIndent === undefined && field.valueAt >= 0 && part.startsWith('#')) {
        // 引号未闭合时 # 可能是多行标题的正文，否则是字段间的独立注释。
        const scalar = field.lines.slice(field.valueAt).join('\n');
        if (!/^['"]/.test(scalar) || QUOTED_TITLE.test(scalar)) break;
      }
      if (field.valueAt < 0 && part && !part.startsWith('#')) {
        field.properties = part.match(TITLE_PROPERTIES)?.[0] || '';
        part = part.slice(field.properties.length);
        field.valueAt = field.lines.length;
        const marker = part.match(BLOCK_SCALAR);
        if (marker) blockIndent = Number(marker[1].match(/[1-9]/)?.[0] || 0);
      }
      field.lines.push(part);
      field.end = line.index + line[0].length;
    }
    // 空标题后若只有缩进注释，替换范围止于 title: 所在行。
    if (field?.valueAt < 0) {
      field.end = block.indexOf('\n', field.start) + 1;
      field.lines.length = 1;
    }
    // 单行标题改名时也保留行尾注释。引号内的 # 和 C# 中的 # 属于标题。
    if (field?.lines.length === 1) {
      const line = field.lines[0];
      field.comment = /^['"]/.test(line)
        ? line.match(QUOTED_TITLE)?.[3]
        : line.match(PLAIN_COMMENT)?.[0];
    }
    return field;
  }

  function unquote(value) {
    const text = value.trim();
    if (/^".*"$/.test(text)) { try { return JSON.parse(text); } catch { return text.slice(1, -1); } }
    if (/^'.*'$/.test(text)) return text.slice(1, -1).replace(/''/g, "'");
    return text;
  }

  function scalarTitle({ lines, valueAt }) {
    if (valueAt < 0) return '';
    const first = lines[valueAt];
    if (BLOCK_SCALAR.test(first)) return lines.slice(valueAt + 1).join(' ');
    // 单行标题框把 YAML 的换行折成空格。双引号内用反斜杠续行时，两行直接相连。
    const value = lines.slice(valueAt).join('\n');
    if (!/^['"]/.test(first)) {
      return value.replace(PLAIN_COMMENT, '').replace(/\n/g, ' ').trim();
    }
    const quoted = value.match(QUOTED_TITLE);
    if (quoted?.[2] === undefined) return unquote((quoted?.[1] ?? value).replace(/\n/g, ' '));
    return quoted[2].replace(/\\(x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|.)|\n/gs, (match, escape) => {
      if (escape === undefined) return ' ';
      if (escape.length === 1) return YAML_ESCAPES[escape] ?? match;
      const code = parseInt(escape.slice(1), 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }).replace(/[\r\n]+/g, ' ');
  }

  function readTitle(text) {
    const frontmatter = text.match(FRONTMATTER);
    if (frontmatter) {
      const field = titleField(frontmatter[2]);
      return field ? scalarTitle(field) : '';
    }
    const first = text.split('\n')[0];
    const heading = first.match(HEADING);
    return heading ? heading[1].trim() : '';
  }

  function writeTitle(text, title) {
    const frontmatter = text.match(FRONTMATTER);
    if (frontmatter) {
      // 有 frontmatter 时标题只写进 title 字段：插到正文开头的 `# 标题` 会挤在
      // frontmatter 前面，frontmatter 随之失效，标签都没了。
      const [, newline, block] = frontmatter;
      const field = titleField(block);
      const start = '---'.length + newline.length;
      const comment = field?.comment ? ' ' + field.comment.trimStart() : '';
      const properties = field?.properties || '';
      const value = title || properties ? ' ' + properties + JSON.stringify(title) : '';
      const replacement = value || comment
        ? 'title:' + value + comment + newline
        : '';
      return text.slice(0, start + (field?.start ?? 0)) + replacement + text.slice(start + (field?.end ?? 0));
    }
    const lines = text.split('\n');
    if (HEADING.test(lines[0])) {
      if (title) lines[0] = `# ${title}`;
      else lines.splice(0, lines[1] === '' ? 2 : 1);
      return lines.join('\n');
    }
    return title ? `# ${title}\n\n${text}` : text;
  }

  /** 标题里不能进文件名的字符换成空格；# | [ ] ^ 会和 [[双链]] 语法冲突，也一并去掉。 */
  function fileNameFrom(title) {
    let name = String(title || '').normalize('NFC')
      .replace(/[\u0000-\u001f<>:"/\\|?*#^[\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '')
      .replace(/[ .]+$/, '');
    name = [...name].slice(0, 60).join('').replace(/[ .]+$/, '');
    const stem = name.split('.')[0].replace(/[ .]+$/, '');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) {
      name = stem + '_' + name.slice(name.indexOf('.') === -1 ? name.length : name.indexOf('.'));
    }
    return name;
  }

  const folder = pathInput.dataset.folder || 'inbox';
  // 保存请求进行中（路径框只读）不跟：服务端正按提交时的路径写文件，这时改路径，
  // 下一次保存就会当成另一篇新笔记。
  const following = () => pathInput.hasAttribute('data-auto-path') && autoPath?.value === '1' && !pathInput.readOnly;

  function syncPath() {
    if (!following()) return;
    const name = fileNameFrom(titleInput.value);
    const path = name ? `${folder}/${name}.md` : '';
    if (path === pathInput.value) return;
    pathInput.value = path;
    // 用 change 通知预览，避免触发下方手动编辑路径的 input 处理。
    pathInput.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // 用户亲手改了路径：从此不再跟着标题变，保存时也不自动避开重名。
  pathInput.addEventListener('input', () => {
    if (autoPath) autoPath.value = '0';
    pathInput.removeAttribute('data-auto-path');
  });

  titleInput.addEventListener('input', () => {
    const next = writeTitle(body.value, titleInput.value.replace(/\s+/g, ' ').trim());
    if (next !== body.value) {
      body.value = next;
      body.dispatchEvent(new Event('input', { bubbles: true }));
    }
    syncPath();
  });

  body.addEventListener('input', event => {
    if (!event.isTrusted) return;
    const title = readTitle(body.value);
    if (title !== titleInput.value.trim()) titleInput.value = title;
    syncPath();
  });

  // 回车从标题跳到正文，接着往下写。
  titleInput.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    body.focus();
    const lines = body.value.split('\n');
    const frontmatter = body.value.match(FRONTMATTER);
    const offset = frontmatter ? frontmatter[0].length : (HEADING.test(lines[0]) ? lines[0].length + 2 : 0);
    const position = Math.min(offset, body.value.length);
    body.setSelectionRange(position, position);
  });

  titleInput.value = readTitle(body.value);
  syncPath();

  window.workstationNewNote = { readTitle, writeTitle, fileNameFrom };
})();
