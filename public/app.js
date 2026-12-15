/* =========================================================
 * 微信公众号推文编辑器 —— 核心逻辑
 * ---------------------------------------------------------
 *  1. Markdown 解析（markdown-it，内置本地依赖）
 *  2. LaTeX 公式渲染（MathJax 3 → 自包含 SVG → 复制时栅格化 PNG）
 *  3. 本地图床（Node 服务 /api/upload）
 *  4. 公众号复制管线（计算样式内联 + div→section + 公式转图）
 * ========================================================= */

(function () {
  'use strict';

  /* ================================================================
   * 0. 基础工具
   * ================================================================ */

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const LS_DOC = 'wxeditor:doc:v1';
  const LS_SETTINGS = 'wxeditor:settings:v1';
  const LS_MATHURL = 'wxeditor:mathurls:v1';

  const DEFAULTS = {
    theme: 'default',
    fontSize: 16,
    lineHeight: 1.75,
    accent: '',
    codeTheme: 'github',
    mathImage: true,
    imgUpload: true,
    wechatDirect: false,
    tableImage: true,
    breaks: true,
    // 知乎发布（参考 zimya/zhihu_obsidian 管线实现）：
    // 默认交给知乎原生排版、使用知乎原生公式标签（eeimg="1"/"2" + //www.zhihu.com/equation）、
    // 并将含公式表格转为 LaTeX \begin{array} 公式块以绕过知乎原生表格不支持公式的限制
    zhihuKeepStyle: false,    // 内联主题样式；默认关掉交给知乎原生排版
    zhihuTitleFromH1: true,   // 首个一级标题作为文章标题，并从正文移除
    zhihuMathTable: true,     // 含公式表格转为 LaTeX \begin{array} 公式块（zhihu_obsidian 方案）
    zhihuTableImage: false,   // 宽表格转图片（知乎原生表格表现更好，默认关）
    zhihuMathMode: 'equation', // equation=知乎原生公式(eeimg="1"/"2",推荐) | png=栅格化后传图床 | latex=纯文本
    zhihuMathMigrated: 2,      // 迁移标记：v2 默认切回 zhihu_obsidian 原生公式方案
    view: 'split',
    width: '677'
  };

  const THEMES = [
    { id: 'default', name: '简约绿', color: '#07c160' },
    { id: 'orange', name: '暖橙', color: '#e8722a' },
    { id: 'blue', name: '商务蓝', color: '#1e6fd9' },
    { id: 'elegant', name: '优雅', color: '#8a6d3b' },
    { id: 'tech', name: '极客', color: '#6c47ff' },
    { id: 'dark', name: '夜间', color: '#4fd1a5' }
  ];

  const ACCENTS = ['', '#07c160', '#1e6fd9', '#e8722a', '#6c47ff', '#e34d59', '#333333'];

  const el = {
    editor: $('#editor'),
    preview: $('#preview'),
    stage: $('.preview-stage'),
    previewScroll: $('#previewScroll'),
    wordCount: $('#wordCount'),
    saveState: $('#saveState'),
    serverBadge: $('#serverBadge'),
    themeGrid: $('#themeGrid'),
    colorRow: $('#colorRow'),
    imgGrid: $('#imgGrid'),
    imgCount: $('#imgCount'),
    imgbedPath: $('#imgbedPath'),
    imgEmpty: $('#imgEmpty'),
    uploadZone: $('#uploadZone'),
    fileInput: $('#fileInput'),
    toast: $('#toast'),
    dropOverlay: $('#dropOverlay')
  };

  const state = {
    settings: Object.assign({}, DEFAULTS),
    serverOk: false,
    mathReady: false,
    draftFile: '',            // 磁盘草稿路径（drafts/current.md）
    draftSavedAt: 0,
    draftFromLocal: false,    // 本次启动用的是浏览器里的旧草稿
    draftHasOther: false,     // 磁盘上还有另一份更新的草稿（另一个浏览器写的）
    sessionKey: (function () {  // 每浏览器 profile 固定一个，用于 drafts/session-xxxx.md 分层
      try {
        const k = localStorage.getItem('wxeditor:session:v1');
        if (k) return k;
        const made = 'session-' + Math.random().toString(36).slice(2, 8);
        localStorage.setItem('wxeditor:session:v1', made);
        return made;
      } catch (e) { return ''; }
    })(),
    wechatConfigured: false,
    wechatHasSecret: false,
    wechatUrlCache: new Map(),   // 仅会话内：本地文件名 → mmbiz 直链
    quotaHit: false,             // 命中 45009 后置位，后续图片直接跳过，避免刷屏式重试
    zhihuTitle: '',              // 最近一次构建出的文章标题（供「复制标题」复用）
    zhihuConfigured: false,      // 是否已配置知乎登录凭据（图片可直传知乎图床）
    busy: false
  };

  function loadSettings() {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}');
      state.settings = Object.assign({}, DEFAULTS, raw);
    } catch (e) { /* ignore */ }
    // 旧版本会把公式图地址持久化，文件被清理后就成了 404，这里一并清掉
    try { localStorage.removeItem(LS_MATHURL); } catch (e) { /* ignore */ }

    // 一次性迁移 v2：采用 zhihu_obsidian 原生公式方案（eeimg="1"/"2" + //www.zhihu.com/equation），
    // 默认切到 equation + 原生排版 + 含公式表格转 LaTeX array
    if ((state.settings.zhihuMathMigrated || 0) < 2) {
      state.settings.zhihuMathMode = 'equation';
      state.settings.zhihuKeepStyle = false;
      if (typeof state.settings.zhihuMathTable !== 'boolean') state.settings.zhihuMathTable = true;
      state.settings.zhihuMathMigrated = 2;
      saveSettings();
    }
  }

  function saveSettings() {
    try { localStorage.setItem(LS_SETTINGS, JSON.stringify(state.settings)); } catch (e) { /* ignore */ }
  }

  let toastTimer = null;
  function toast(msg, type, duration) {
    el.toast.textContent = msg;
    el.toast.className = 'toast show' + (type === 'error' ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.className = 'toast'; }, duration || 2400);
  }

  function debounce(fn, wait) {
    let t = null;
    return function (...args) {
      clearTimeout(t);
      t = setTimeout(() => fn.apply(this, args), wait);
    };
  }

  /* ================================================================
   * 1. Markdown 解析器
   * ================================================================ */

  /**
   * 公式插件：支持 $...$ / $$...$$ 行内，$$ 独占行包裹的块级，
   * 以及 $$ ... $$ 单行块级。
   * 输出 <wx-math data-tex="..." data-display="0|1">，由 MathJax 后续填充 SVG。
   */
  function mathPlugin(md) {
    // 零宽/不可见字符（U+200B~200D、U+2060、U+FEFF）肉眼看不见，却会让
    // endsWith('$$') 这类行尾判断失败：块级公式被误判成「未闭合」，一路吞掉
    // 后面的正文，直到遇到下一个以 $$ 结尾的行（真实笔记里表现为第 3、4 节
    // 的标题和正文凭空消失，只剩一条黑条）。所以判定定界符前先去掉它们。
    const INVISIBLE_RE = /[\u200B-\u200D\u2060\uFEFF]/g;
    const normLine = (s) => s.replace(INVISIBLE_RE, '').trim();

    function makeToken(state, type, content, display) {
      const token = state.push(type, 'math', 0);
      token.content = content;
      token.meta = { display };
      return token;
    }

    // ---- 行内公式 ----
    md.inline.ruler.after('escape', 'math_inline', function (state, silent) {
      const src = state.src;
      const start = state.pos;
      if (src.charCodeAt(start) !== 0x24 /* $ */) return false;
      if (start > 0 && src[start - 1] === '\\') return false;

      const isDouble = src[start + 1] === '$';
      const openLen = isDouble ? 2 : 1;
      const contentStart = start + openLen;
      if (contentStart >= src.length) return false;
      const first = src[contentStart];
      if (!isDouble && (first === ' ' || first === '\n' || first === '\t')) return false;

      let end = -1;
      for (let i = contentStart; i < src.length; i++) {
        const ch = src[i];
        if (ch === '\\') { i++; continue; }
        if (ch === '\n') {
          // 允许公式内换行，但连续两个换行视为段落中断
          if (src[i + 1] === '\n') break;
          continue;
        }
        if (isDouble) {
          if (ch === '$' && src[i + 1] === '$') { end = i; break; }
        } else if (ch === '$') {
          const prev = src[i - 1];
          const next = src[i + 1] || '';
          if (prev === ' ' || prev === '\n' || prev === '\t') continue;
          if (/[0-9]/.test(next)) continue; // 规避 $5、$10 之类的金额
          end = i;
          break;
        }
      }
      if (end < 0) return false;
      const tex = src.slice(contentStart, end);
      if (!tex.trim()) return false;

      if (!silent) makeToken(state, 'math_inline', tex, isDouble);
      state.pos = end + openLen;
      return true;
    });

    // ---- 块级公式 ----
    md.block.ruler.before('fence', 'math_block', function (state, startLine, endLine, silent) {
      const startPos = state.bMarks[startLine] + state.tShift[startLine];
      const max = state.eMarks[startLine];
      const line = normLine(state.src.slice(startPos, max));
      if (!line.startsWith('$$')) return false;

      // 情形 A：单行 $$ ... $$
      if (line.length >= 4 && line.endsWith('$$') && line.slice(2, -2).trim()) {
        if (silent) return true;
        const token = makeToken(state, 'math_block', line.slice(2, -2).trim(), true);
        token.map = [startLine, startLine + 1];
        state.line = startLine + 1;
        return true;
      }

      // 情形 B：多行 $$ ... $$（支持首行/末行带公式内容或 $$ 独占一行）
      const buf = [];
      const firstRest = line.slice(2).trim();
      if (firstRest) buf.push(firstRest);
      let nextLine = startLine + 1;
      let closed = false;
      for (; nextLine < endLine; nextLine++) {
        const s = state.bMarks[nextLine] + state.tShift[nextLine];
        const e = state.eMarks[nextLine];
        const text = state.src.slice(s, e);
        const trimmed = normLine(text);
        if (!trimmed) break; // 空行即中断：没闭合就不当公式块，别把后文吞进来
        if (trimmed === '$$') {
          closed = true;
          break;
        }
        if (trimmed.endsWith('$$')) {
          const closeIdx = trimmed.lastIndexOf('$$');
          const beforeClose = trimmed.slice(0, closeIdx);
          if (beforeClose.trim()) buf.push(beforeClose);
          closed = true;
          break;
        }
        buf.push(text);
      }
      if (!closed || !buf.length) return false;
      if (silent) return true;
      const token = makeToken(state, 'math_block', buf.join('\n'), true);
      token.map = [startLine, nextLine + 1];
      state.line = nextLine + 1;
      return true;
    }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });

    const renderMath = (display) => (tokens, idx) => {
      const tex = tokens[idx].content;
      const isDisplay = Boolean(
        display ||
        (tokens[idx].meta && tokens[idx].meta.display) ||
        /\\tag\b|\\begin\{(?:align|equation|gather|multline|flalign)\*?\}/.test(tex)
      );
      return '<wx-math class="wx-math' + (isDisplay ? ' wx-math-display' : '') +
        '" data-display="' + (isDisplay ? '1' : '0') +
        '" data-tex="' + md.utils.escapeHtml(tex) + '"></wx-math>';
    };
    md.renderer.rules.math_inline = renderMath(false);
    md.renderer.rules.math_block = renderMath(true);
  }

  /**
   * 任务列表：把 "- [ ] xxx" / "- [x] xxx" 渲染为带方框的列表项。
   * 公众号不支持 input，用 ☐ / ☑ 字符表达。
   */
  function taskListPlugin(md) {
    md.core.ruler.after('inline', 'task_list', function (state) {
      const tokens = state.tokens;
      for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].type !== 'list_item_open') continue;
        for (let j = i + 1; j < tokens.length; j++) {
          if (tokens[j].type === 'list_item_close') break;
          if (tokens[j].type !== 'inline') continue;
          const m = tokens[j].content.match(/^\[([ xX])\]\s+/);
          if (m) {
            const box = m[1].trim() ? '☑' : '☐';
            const children = tokens[j].children || [];
            for (const c of children) {
              if (c.type === 'text') {
                c.content = c.content.replace(/^\[([ xX])\]\s+/, box + ' ');
                break;
              }
            }
          }
          break;
        }
      }
    });
  }

  /**
   * 图片图注：独占一段的图片渲染为 figure + figcaption。
   * 说明文字优先取 title，其次取 alt —— 与 mdnice 的习惯一致，
   * 因为多数人习惯把图注直接写在 alt 里。
   */
  function figurePlugin(md) {
    md.core.ruler.after('inline', 'figure_images', function (state) {
      const tokens = state.tokens;
      const esc = md.utils.escapeHtml;

      for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].type !== 'paragraph_open') continue;
        const inline = tokens[i + 1];
        const close = tokens[i + 2];
        if (!inline || inline.type !== 'inline' || !close || close.type !== 'paragraph_close') continue;

        const children = (inline.children || []).filter(function (t) {
          return !(t.type === 'text' && !t.content.trim());
        });
        if (children.length !== 1 || children[0].type !== 'image') continue;

        const img = children[0];
        const alt = (img.content || '').trim();
        const title = (img.attrGet('title') || '').trim();
        const caption = title || alt;
        if (!caption) continue;

        const src = img.attrGet('src') || '';

        // 图注里常带 $...$ 公式：用行内解析器重新过一遍，让数学公式走 math_inline，
        // 而不是整段 escapeHtml 后当纯文本输出（那样图注里会直接显示 LaTeX 源码）。
        const capTokens = [];
        md.inline.parse(caption, md, state.env || {}, capTokens);
        for (const t of capTokens) {
          // 图注里的裸 HTML 按纯文本处理，避免注入标签
          if (t.type === 'html_inline') t.type = 'text';
        }

        const open = new state.Token('html_block', '', 0);
        open.content = '<figure class="wx-figure">' +
          '<img src="' + esc(src) + '" alt="' + esc(alt) + '"' +
          (title ? ' title="' + esc(title) + '"' : '') + '>' +
          // data-raw-caption 给知乎管线用：那里要的是原始文本（含 LaTeX），不是渲染后的 DOM
          '<figcaption data-raw-caption="' + esc(caption) + '">';
        open.block = true;

        const capInline = new state.Token('inline', '', 0);
        capInline.children = capTokens;
        capInline.content = caption;

        const closeBlock = new state.Token('html_block', '', 0);
        closeBlock.content = '</figcaption></figure>\n';
        closeBlock.block = true;

        // 整段替换为块级 HTML，避免出现 <p><figure> 的非法嵌套
        tokens.splice(i, 3, open, capInline, closeBlock);
      }
    });
  }

  /**
   * 脚注插件（对齐 zhihu_obsidian 的 src/footnote.ts & src/custom_render.ts）：
   * 支持 `[^id]` 引用与 `[^id]: 说明文字 https://example.com` 定义。
   * 渲染为带 `data-text` / `data-url` / `data-draft-node="inline"` / `data-draft-type="reference"` / `data-numero`
   * 的 `<sup>` 节点，知乎管线直接保留该原生引用结构并移除文末脚注列表，公众号/预览则保留文末脚注。
   */
  function footnotePlugin(md) {
    function extractContentAndUrl(rawText) {
      const s = String(rawText || '').trim();
      // 优先匹配 Markdown 链接 [text](https://...)
      const mdLinkMatch = s.match(/\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/);
      if (mdLinkMatch) {
        const url = mdLinkMatch[2];
        const text = (s.replace(mdLinkMatch[0], mdLinkMatch[1]).replace(/\s+/g, ' ').trim()) || mdLinkMatch[1] || url;
        return { text, url };
      }
      const urlRegex = /(https?:\/\/[^\s)\]]+)/;
      const match = s.match(urlRegex);
      if (match) {
        const url = match[0];
        const text = s.replace(url, '').replace(/\s+/g, ' ').trim() || url;
        return { text, url };
      }
      return { text: s, url: '' };
    }

    // 块级：收集 `[^id]: content` 定义
    md.block.ruler.before('reference', 'footnote_def', function (state, startLine, endLine, silent) {
      const start = state.bMarks[startLine] + state.tShift[startLine];
      const max = state.eMarks[startLine];
      const line = state.src.slice(start, max);
      const m = line.match(/^\[\^([^\]]+)\]:\s*(.*)$/);
      if (!m) return false;
      if (silent) return true;

      const id = m[1].trim();
      const buf = [m[2]];
      let nextLine = startLine + 1;
      for (; nextLine < endLine; nextLine++) {
        const s = state.bMarks[nextLine];
        const e = state.eMarks[nextLine];
        const rawLine = state.src.slice(s, e);
        if (!rawLine.trim()) break;
        if (/^(?:\s{2,}|\t)/.test(rawLine)) {
          buf.push(rawLine.trim());
        } else {
          break;
        }
      }
      if (!state.env.footnotes) state.env.footnotes = { defs: Object.create(null), order: [] };
      state.env.footnotes.defs[id] = extractContentAndUrl(buf.join(' '));
      state.line = nextLine;
      return true;
    });

    // 行内：匹配 `[^id]`
    md.inline.ruler.after('image', 'footnote_ref', function (state, silent) {
      const start = state.pos;
      const max = state.posMax;
      if (start + 3 > max) return false;
      if (state.src.charCodeAt(start) !== 0x5B /* [ */ || state.src.charCodeAt(start + 1) !== 0x5E /* ^ */) {
        return false;
      }
      let pos = start + 2;
      while (pos < max && state.src.charCodeAt(pos) !== 0x5D /* ] */ && state.src.charCodeAt(pos) !== 0x0A) {
        pos++;
      }
      if (pos >= max || state.src.charCodeAt(pos) !== 0x5D) return false;
      if (pos + 1 < max && state.src.charCodeAt(pos + 1) === 0x3A /* : */) return false;

      const id = state.src.slice(start + 2, pos).trim();
      if (!id) return false;
      if (!silent) {
        if (!state.env.footnotes) state.env.footnotes = { defs: Object.create(null), order: [] };
        let idx = state.env.footnotes.order.indexOf(id);
        if (idx === -1) {
          state.env.footnotes.order.push(id);
          idx = state.env.footnotes.order.length - 1;
        }
        const token = state.push('footnote_ref', 'sup', 0);
        token.meta = { id: id, numero: idx + 1 };
      }
      state.pos = pos + 1;
      return true;
    });

    md.renderer.rules.footnote_ref = function (tokens, idx, options, env) {
      const meta = tokens[idx].meta || {};
      const id = meta.id || '';
      const numero = meta.numero || 1;
      const def = (env && env.footnotes && env.footnotes.defs && env.footnotes.defs[id]) || { text: id, url: '' };
      const esc = md.utils.escapeHtml;
      return '<sup class="wx-footnote" data-text="' + esc(def.text) +
        '" data-url="' + esc(def.url) +
        '" data-draft-node="inline" data-draft-type="reference" data-numero="' + numero +
        '">[' + numero + ']</sup>';
    };

    // 文末追加脚注列表（供预览与公众号使用；知乎管线在 adaptForZhihu 中移除 .wx-footnotes）
    md.core.ruler.after('inline', 'footnote_tail', function (state) {
      const fn = state.env && state.env.footnotes;
      if (!fn || !fn.order || !fn.order.length) return;
      const esc = md.utils.escapeHtml;
      const items = fn.order.map(function (id, i) {
        const def = fn.defs[id] || { text: id, url: '' };
        const num = i + 1;
        const urlHtml = def.url ? ' <span class="wx-fn-url">' + esc(def.url) + '</span>' : '';
        return '<li id="fn-' + num + '"><span class="wx-fn-text">' + esc(def.text) + '</span>' + urlHtml + '</li>';
      }).join('');
      const block = new state.Token('html_block', '', 0);
      block.content = '<section class="wx-footnotes"><hr><ol>' + items + '</ol></section>\n';
      block.block = true;
      state.tokens.push(block);
    });
  }

  const md = window.markdownit({
    html: true,
    xhtmlOut: false,
    breaks: true,
    linkify: true,
    typographer: false,
    highlight: function (str, lang) {
      const esc = md.utils.escapeHtml(str);
      if (lang && window.hljs && hljs.getLanguage(lang)) {
        try {
          const out = hljs.highlight(str, { language: lang, ignoreIllegals: true }).value;
          return '<pre class="code-block"><code class="hljs language-' + lang + '">' + out + '</code></pre>';
        } catch (e) { /* fallthrough */ }
      }
      return '<pre class="code-block"><code class="hljs">' + esc + '</code></pre>';
    }
  });

  md.use(mathPlugin);
  md.use(taskListPlugin);
  md.use(figurePlugin);
  md.use(footnotePlugin);

  // 简单清洗：去掉脚本类标签与事件属性（本地工具的最小防护）
  function sanitize(html) {
    return html
      .replace(/<\s*(script|style|iframe|object|embed)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
      .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '')
      .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '')
      .replace(/javascript:/gi, '');
  }

  /* ================================================================
   * 2. MathJax 渲染
   * ================================================================ */

  const svgCache = new Map();

  function whenMathJax() {
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        if (window.MathJax && MathJax.startup && MathJax.startup.promise) {
          MathJax.startup.promise.then(() => {
            // 预热：先触发一次 \boldsymbol，把懒加载的扩展拉起来。
            // 否则首个含 \boldsymbol 的公式会抛 "MathJax retry" 而显示成原始 TeX。
            for (let i = 0; i < 2; i++) {
              try { MathJax.tex2svg('\\boldsymbol{x}', { display: false }); } catch (e) { /* 第一次必然抛 retry */ }
            }
            resolve(true);
          }).catch(() => resolve(false));
          return;
        }
        if (Date.now() - started > 12000) return resolve(false);
        setTimeout(tick, 60);
      };
      tick();
    });
  }

  function mathSvgHTML(tex, display) {
    const key = (display ? 'D' : 'I') + '|' + tex;
    if (svgCache.has(key)) return svgCache.get(key);

    // MathJax 的扩展是懒加载的：第一次用到 \boldsymbol 这类宏时，tex2svg 会抛
    // "MathJax retry"，紧接着再调用就正常了。不重试的话，第一个用到该扩展的
    // 公式会被当成渲染失败（预览里显示原始 TeX），后面的公式也跟着废掉。
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const out = MathJax.tex2svg(tex, { display: display, em: 16, ex: 8, containerWidth: 100000 });
        const svg = out.querySelector ? out.querySelector('svg') : null;
        if (!svg) throw new Error('MathJax 未返回 SVG');
        const html = svg.outerHTML;
        if (svgCache.size > 600) svgCache.clear();
        svgCache.set(key, html);
        return html;
      } catch (err) {
        lastErr = err;
        if (!/retry/i.test(String(err && err.message))) throw err;
      }
    }
    throw lastErr || new Error('MathJax 渲染重试超限');
  }

  function typesetMath(root) {
    const nodes = $$('.wx-math:not([data-typeset])', root);
    if (!nodes.length) return;
    nodes.forEach((node) => {
      node.setAttribute('data-typeset', '1');
      const tex = node.getAttribute('data-tex') || '';
      const display = node.getAttribute('data-display') === '1';
      if (!state.mathReady) {
        node.innerHTML = '<span class="wx-math-error">' + escapeHtml(tex) + '</span>';
        return;
      }
      try {
        node.innerHTML = mathSvgHTML(tex, display);
      } catch (err) {
        node.innerHTML = '<span class="wx-math-error" title="' +
          escapeHtml(String(err.message || err)) + '">' + escapeHtml(tex) + '</span>';
      }
    });
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /* ================================================================
   * 3. 渲染管线
   * ================================================================ */

  let renderSeq = 0;

  function render() {
    const seq = ++renderSeq;
    const src = el.editor.value;
    let html = '';
    try {
      html = sanitize(md.render(src));
    } catch (err) {
      html = '<p style="color:#d93025">解析出错：' + escapeHtml(err.message) + '</p>';
    }
    el.preview.innerHTML = html;
    typesetMath(el.preview);
    updateWordCount(src);
    if (seq === renderSeq) el.saveState.textContent = '编辑中…';
  }

  const renderDebounced = debounce(() => {
    render();
    saveDoc(); // 内部会更新状态栏（已保存到本地 → 已保存到磁盘）
  }, 220);

  function updateWordCount(src) {
    const text = src.replace(/```[\s\S]*?```/g, '')
      .replace(/\$\$[\s\S]*?\$\$/g, '')
      .replace(/[#>*`\-\[\]()!|]/g, '');
    const chars = text.replace(/\s/g, '').length;
    const minutes = Math.max(1, Math.round(chars / 400));
    el.wordCount.textContent = chars + ' 字 · 约 ' + minutes + ' 分钟';
  }

  /* ================================================================
   * 4. 文档存取
   * ================================================================ */

  let draftSaveTimer = 0;
  let draftSaving = false;
  let draftDirty = false;

  /** 本地草稿：先写 localStorage（同步、兜底），再防抖落盘到 drafts/*.md */
  function saveDoc() {
    try { localStorage.setItem(LS_DOC, el.editor.value); } catch (e) { /* ignore */ }
    draftDirty = true;
    el.saveState.textContent = '已保存到本地';
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(flushDraftToDisk, 800);
  }

  /** 把草稿写到服务器 drafts/current.md；失败不影响编辑，只在状态栏提示 */
  async function flushDraftToDisk() {
    if (draftSaving) return; // 上一轮还在写，等它的 finally 再补一次
    draftSaving = true;
    draftDirty = false;
    try {
      const markdown = el.editor.value;
      const res = await fetch('/api/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: markdown, title: firstHeading(markdown), sessionKey: state.sessionKey })
      });
      const data = await res.json().catch(() => ({ ok: false }));
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      const t = new Date(data.savedAt || Date.now());
      const hh = String(t.getHours()).padStart(2, '0');
      const mm = String(t.getMinutes()).padStart(2, '0');
      el.saveState.textContent = '已保存到磁盘 ' + hh + ':' + mm;
      el.saveState.title = '草稿文件：' + (data.file || 'drafts/current.md');
      state.draftFile = data.file || '';
    } catch (e) {
      el.saveState.textContent = '本地已存（磁盘草稿离线）';
      el.saveState.title = '无法写入 drafts/：' + e.message;
    } finally {
      draftSaving = false;
      if (draftDirty) draftSaveTimer = setTimeout(flushDraftToDisk, 400);
    }
  }

  function firstHeading(md) {
    const m = /^#{1,6}\s+(.+)$/m.exec(md || '');
    return m ? m[1].trim() : '';
  }


  /** 读取 drafts/current.md；没有文件或服务离线时返回空串 */
  async function loadDraftFromDisk() {
    try {
      const q = state.sessionKey ? '?key=' + encodeURIComponent(state.sessionKey) : '';
      const res = await fetch('/api/draft' + q, { cache: 'no-store' });
      if (!res.ok) return '';
      const data = await res.json();
      if (!data || !data.ok || !data.exists || !String(data.markdown || '').trim()) return '';
      state.draftFile = data.file || '';
      state.draftSavedAt = data.savedAt || 0;
      state.draftHasOther = Boolean(data.hasOther);
      return data.markdown;
    } catch (e) {
      return '';
    }
  }

  async function loadInitialDoc() {
    // ?doc=<相对地址> 直接加载指定 Markdown，便于预览与回归测试
    // 例：/?doc=__t.md  （优先级高于本地草稿，不写入草稿）
    const docUrl = new URLSearchParams(location.search).get('doc');
    if (docUrl) {
      try {
        const res = await fetch(docUrl);
        if (res.ok) return await res.text();
      } catch (e) { /* 加载失败则回退到草稿 */ }
    }
    // 磁盘草稿（drafts/current.md）是主要来源：换端口 / 换主机名 / 换浏览器都读得到同一份
    const disk = await loadDraftFromDisk();
    if (disk) return disk;

    const saved = localStorage.getItem(LS_DOC);
    if (saved && saved.trim()) {
      state.draftFromLocal = true;
      return saved;
    }
    try {
      const res = await fetch('demo.md');
      if (res.ok) return await res.text();
    } catch (e) { /* ignore */ }
    return '# 开始写作\n\n在左侧输入 Markdown，右侧实时预览。\n\n行内公式 $E=mc^2$，块级公式：\n\n$$\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n$$\n';
  }

  /* ================================================================
   * 5. 编辑器交互
   * ================================================================ */

  function getSelectionRange() {
    const ta = el.editor;
    return { start: ta.selectionStart, end: ta.selectionEnd };
  }

  function replaceRange(start, end, text, selStart, selEnd) {
    const ta = el.editor;
    const value = ta.value;
    ta.value = value.slice(0, start) + text + value.slice(end);
    ta.focus();
    const s = selStart == null ? start + text.length : selStart;
    const e = selEnd == null ? s : selEnd;
    ta.setSelectionRange(s, e);
    render();
    saveDoc();
  }

  function wrapSelection(before, after, placeholder) {
    const { start, end } = getSelectionRange();
    const selected = el.editor.value.slice(start, end) || placeholder || '';
    replaceRange(start, end, before + selected + after, start + before.length, start + before.length + selected.length);
  }

  function prefixLines(prefix, { numbered = false, placeholder = '' } = {}) {
    const ta = el.editor;
    const { start, end } = getSelectionRange();
    const value = ta.value;
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    let lineEnd = value.indexOf('\n', end);
    if (lineEnd === -1) lineEnd = value.length;
    const block = value.slice(lineStart, lineEnd) || placeholder;
    const lines = block.split('\n');
    const out = lines.map((line, i) => {
      if (numbered) return (i + 1) + '. ' + line.replace(/^\s*\d+\.\s*/, '');
      return prefix + line.replace(/^\s*([-*+]\s+|#{1,6}\s+)/, '');
    }).join('\n');
    replaceRange(lineStart, lineEnd, out, lineStart, lineStart + out.length);
  }

  function insertAtLineStart(text) {
    const ta = el.editor;
    const { start } = getSelectionRange();
    const value = ta.value;
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    replaceRange(lineStart, lineStart, text, lineStart + text.length);
  }


  /* ================================================================
   * 公式编辑器（点选符号 + 实时预览，面向 LaTeX 初学者）
   * ================================================================ */

  // 每一项：[按钮显示, 插入内容, 是否可包裹选中文字]
  const MATH_PALETTE = {
    basic: [
      ['a+b', 'a + b', false],
      ['a−b', 'a - b', false],
      ['a×b', 'a \\times b', false],
      ['a÷b', 'a \\div b', false],
      ['a/b', '\\frac{a}{b}', true],
      ['aⁿ', 'a^{n}', true],
      ['aₙ', 'a_{n}', true],
      ['x²', 'x^{2}', true],
      ['= , ≥ , ≈', '= , \\geq , \\approx', false],
      ['括号', '\\left( x \\right)', true],
      ['绝对值', '\\left| x \\right|', true],
      ['省略号', '\\cdots', false]
    ],
    greek: [
      ['α', '\\alpha'], ['β', '\\beta'], ['γ', '\\gamma'], ['δ', '\\delta'],
      ['ε', '\\varepsilon'], ['ζ', '\\zeta'], ['η', '\\eta'], ['θ', '\\theta'],
      ['λ', '\\lambda'], ['μ', '\\mu'], ['ν', '\\nu'], ['ξ', '\\xi'],
      ['π', '\\pi'], ['ρ', '\\rho'], ['σ', '\\sigma'], ['τ', '\\tau'],
      ['φ', '\\phi'], ['χ', '\\chi'], ['ψ', '\\psi'], ['ω', '\\omega'],
      ['Γ', '\\Gamma'], ['Δ', '\\Delta'], ['Θ', '\\Theta'], ['Λ', '\\Lambda'],
      ['Ξ', '\\Xi'], ['Π', '\\Pi'], ['Σ', '\\Sigma'], ['Φ', '\\Phi'],
      ['Ψ', '\\Psi'], ['Ω', '\\Omega']
    ],
    ops: [
      ['±', '\\pm'], ['∓', '\\mp'], ['×', '\\times'], ['÷', '\\div'],
      ['·', '\\cdot'], ['∗', '\\ast'], ['≤', '\\leq'], ['≥', '\\geq'],
      ['≠', '\\neq'], ['≈', '\\approx'], ['∼', '\\sim'], ['∝', '\\propto'],
      ['∞', '\\infty'], ['∂', '\\partial'], ['∇', '\\nabla'], ['°', '^{\\circ}'],
      ['∈', '\\in'], ['∉', '\\notin'], ['⊂', '\\subset'], ['∪', '\\cup'],
      ['∩', '\\cap'], ['∅', '\\varnothing'], ['∀', '\\forall'], ['∃', '\\exists'],
      ['∴', '\\therefore'], ['∠', '\\angle'], ['⊥', '\\perp'], ['∥', '\\parallel']
    ],
    frac: [
      ['分数', '\\frac{分子}{分母}', true],
      ['斜杠分数', 'a/b', true],
      ['根号', '\\sqrt{x}', true],
      ['n 次根', '\\sqrt[n]{x}', true],
      ['大分数', '\\dfrac{a}{b}', true],
      ['连分数', 'a_0 + \\cfrac{1}{a_1 + \\cfrac{1}{a_2}}', false],
      ['二项式', '\\binom{n}{k}', false]
    ],
    subsup: [
      ['下标 aₙ', 'a_{n}', true],
      ['上标 aⁿ', 'a^{n}', true],
      ['上下标', 'x_{i}^{2}', true],
      ['前置上下标', '{}_{a}^{b}X', true],
      ['撇号', "f'(x)", false],
      ['矢量箭头', '\\vec{v}', true],
      ['头顶横线', '\\overline{x}', true],
      ['帽子', '\\hat{x}', true],
      ['波浪', '\\tilde{x}', true],
      ['dot', '\\dot{x}', true]
    ],
    func: [
      ['sin', '\\sin ', false], ['cos', '\\cos ', false], ['tan', '\\tan ', false],
      ['cot', '\\cot ', false], ['sec', '\\sec ', false], ['csc', '\\csc ', false],
      ['arcsin', '\\arcsin ', false], ['arctan', '\\arctan ', false],
      ['log', '\\log ', false], ['ln', '\\ln ', false], ['exp', '\\exp ', false],
      ['lim', '\\lim_{x \\to 0} ', false],
      ['max', '\\max ', false], ['min', '\\min ', false], ['abs', '\\left| x \\right|', true],
      ['分段讨论', 'f(x) = \\begin{cases} a, & x > 0 \\\\ b, & x \\leq 0 \\end{cases}', false]
    ],
    sumint: [
      ['求和', '\\sum_{i=1}^{n} ', false],
      ['求和（展开）', '\\sum_{i=1}^{n} a_i', false],
      ['连乘', '\\prod_{i=1}^{n} ', false],
      ['积分', '\\int_{a}^{b} ', false],
      ['多重积分', '\\iint_{D} ', false],
      ['环路积分', '\\oint_{C} ', false],
      ['定积分示例', '\\int_{0}^{1} x^{2}\\,dx = \\frac{1}{3}', false],
      ['极限式', '\\lim_{n \\to \\infty} \\left(1 + \\frac{1}{n}\\right)^{n} = e', false]
    ],
    struct: [
      ['矩阵', '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', false],
      ['方括号矩阵', '\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}', false],
      ['行列式', '\\begin{vmatrix} a & b \\\\ c & d \\end{vmatrix}', false],
      ['多行对齐', '\\begin{aligned} a &= b + c \\\\ d &= e - f \\end{aligned}', false],
      ['方程组 cases', '\\begin{cases} x + y = 1 \\\\ x - y = 0 \\end{cases}', false],
      ['分情况函数', 'f(x) = \\begin{cases} \\dfrac{\\sin x}{x}, & x \\neq 0 \\\\ 1, & x = 0 \\end{cases}', false],
      ['下定义等号', 'a \\overset{\\text{def}}{=} b', false],
      ['上面加文字', '\\underset{n \\to \\infty}{\\lim} a_n', false]
    ],
    arrow: [
      ['→', '\\to'], ['⇒', '\\Rightarrow'], ['⇔', '\\Leftrightarrow'],
      ['↦', '\\mapsto'], ['↑', '\\uparrow'], ['↓', '\\downarrow'],
      ['⇌（可逆）', '\\rightleftharpoons'], ['⟶（长箭头）', '\\longrightarrow'],
      ['因此 →', '\\therefore'], ['因为 ∵', '\\because']
    ]
  };

  let mathEditorRange = { start: 0, end: 0 };

  function mathPaletteRender(cat) {
    const box = $('#mathPalette');
    if (!box) return;
    box.innerHTML = '';
    const items = MATH_PALETTE[cat] || [];
    for (const item of items) {
      const label = item[0];
      const tex = item[1];
      const wrap = Boolean(item[2]);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'math-btn' + (/^[\\]/.test(tex) ? ' mono' : '');
      btn.textContent = label;
      btn.title = wrap ? (tex + '（选中文字后点击可包裹）') : tex;
      btn.addEventListener('mousedown', (e) => e.preventDefault()); // 别让按钮抢走输入框焦点
      btn.addEventListener('click', () => mathEditorInsert(tex, wrap));
      box.appendChild(btn);
    }
  }

  /** 在公式输入框的光标处插入模板；wrap 时先包住选中的文字 */
  function mathEditorInsert(template, wrap) {
    const ta = $('#mathInput');
    if (!ta) return;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const selected = ta.value.slice(start, end);
    let text = template;
    let caret = start + template.length;

    if (wrap && selected) {
      // 用选中的文字替换模板里的占位文字（如 分子 / 分母 / x）
      const replaced = template.replace(/{(分子|分母|a|b|x|n|left|right)\}/g, '{' + selected + '}');
      text = replaced !== template ? replaced : template;
    } else if (wrap) {
      // 没有选中：把光标放到第一个占位符里
      const m = /{([^{}]*)}/.exec(template);
      if (m) caret = start + m.index + 1;
    }

    ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
    ta.focus();
    ta.setSelectionRange(caret, caret);
    mathEditorPreview();
  }

  function mathEditorPreview() {
    const tex = ($('#mathInput') || {}).value || '';
    const box = $('#mathPreview');
    const hint = $('#mathHint');
    if (!box) return;
    if (!tex.trim()) {
      box.innerHTML = '<span class="math-empty">在左侧点选符号，或直接输入 LaTeX</span>';
      if (hint) { hint.className = 'math-hint'; hint.textContent = '点选符号会插入到光标处；选中文字后再点分数/根号可以把它包起来。'; }
      return;
    }
    // MathJax 还在加载时先别报错，加载完再自动刷新一次预览
    if (!state.mathReady) {
      box.innerHTML = '<span class="math-empty">公式引擎加载中…</span>';
      if (hint) { hint.className = 'math-hint'; hint.textContent = '正在加载 MathJax，稍等片刻会自动预览。'; }
      whenMathJax().then(() => { state.mathReady = true; mathEditorPreview(); }).catch(() => {});
      return;
    }
    try {
      box.innerHTML = mathSvgHTML(tex, $('#mathBlockMode') && $('#mathBlockMode').checked);
      if (hint) {
        hint.className = 'math-hint';
        hint.textContent = '预览正常；点「插入」写入编辑区。';
      }
    } catch (err) {
      box.innerHTML = '<span class="math-empty">公式有语法错误，先别急着插入</span>';
      if (hint) {
        hint.className = 'math-hint err';
        hint.textContent = '语法错误：' + String(err && err.message || err);
      }
    }
  }

  function openMathEditor() {
    const modal = $('#mathModal');
    if (!modal) return;
    mathEditorRange = getSelectionRange();
    const selected = el.editor.value.slice(mathEditorRange.start, mathEditorRange.end);
    const ta = $('#mathInput');
    // 选中内容本身是 $…$ 或 $$…$$ 时，把里面的公式取出来继续编辑
    let seed = selected || '';
    const inner = /^\${1,2}([\s\S]*?)\${1,2}$/.exec(seed.trim());
    if (inner) seed = inner[1].trim();
    if (ta) ta.value = seed;
    const blockBox = $('#mathBlockMode');
    if (blockBox) blockBox.checked = !!(selected && /^\s*\$\$/.test(selected));
    $$('.math-cat').forEach((b, i) => b.classList.toggle('active', i === 0));
    mathPaletteRender('basic');
    mathEditorPreview();
    modal.classList.add('show');
    if (ta) setTimeout(() => ta.focus(), 30);
  }

  function closeMathEditor() {
    const modal = $('#mathModal');
    if (modal) modal.classList.remove('show');
  }

  function insertMathFromEditor() {
    const tex = (($('#mathInput') || {}).value || '').trim();
    if (!tex) { closeMathEditor(); return; }
    const isBlock = Boolean($('#mathBlockMode') && $('#mathBlockMode').checked);
    const text = isBlock ? '\n$$\n' + tex + '\n$$\n' : '$' + tex + '$';
    const { start, end } = mathEditorRange;
    replaceRange(start, end, text);
    closeMathEditor();
    toast(isBlock ? '已插入块级公式' : '已插入行内公式');
  }

  function initMathEditor() {
    if (!$('#mathModal')) return;
    $$('.math-cat').forEach((btn) => {
      btn.addEventListener('click', () => {
        $$('.math-cat').forEach((b) => b.classList.toggle('active', b === btn));
        mathPaletteRender(btn.dataset.cat);
      });
    });
    const ta = $('#mathInput');
    if (ta) {
      ta.addEventListener('input', mathEditorPreview);
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); insertMathFromEditor(); }
        if (e.key === 'Escape') { e.preventDefault(); closeMathEditor(); }
      });
    }
    const blockBox = $('#mathBlockMode');
    if (blockBox) blockBox.addEventListener('change', mathEditorPreview);
    $('#btnInsertMath').addEventListener('click', insertMathFromEditor);
    $('#btnCancelMath').addEventListener('click', closeMathEditor);
    $('#btnCloseMathModal').addEventListener('click', closeMathEditor);
    $('#mathModal').addEventListener('click', (e) => { if (e.target === $('#mathModal')) closeMathEditor(); });
  }

  const COMMANDS = {
    h1: () => prefixLines('# ', { placeholder: '标题' }),
    h2: () => prefixLines('## ', { placeholder: '标题' }),
    h3: () => prefixLines('### ', { placeholder: '标题' }),
    bold: () => wrapSelection('**', '**', '加粗文字'),
    italic: () => wrapSelection('*', '*', '斜体文字'),
    strike: () => wrapSelection('~~', '~~', '删除线'),
    code: () => wrapSelection('`', '`', 'code'),
    link: () => wrapSelection('[', '](https://)', '链接文字'),
    quote: () => prefixLines('> ', { placeholder: '引用内容' }),
    ul: () => prefixLines('- ', { placeholder: '列表项' }),
    ol: () => prefixLines('', { numbered: true, placeholder: '列表项' }),
    hr: () => {
      const { start } = getSelectionRange();
      replaceRange(start, start, '\n\n---\n\n');
    },
    table: () => {
      const tpl = '\n| 列 1 | 列 2 | 列 3 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |\n| 内容 | 内容 | 内容 |\n\n';
      const { start, end } = getSelectionRange();
      replaceRange(start, end, tpl);
    },
    'math-inline': () => wrapSelection('$', '$', 'E=mc^2'),
    'math-block': () => {
      const { start, end } = getSelectionRange();
      const sel = el.editor.value.slice(start, end) || '\\int_0^1 x^2\\,dx = \\frac{1}{3}';
      const block = '\n$$\n' + sel + '\n$$\n';
      replaceRange(start, end, block);
    },
    'math-align': () => {
      const tpl = '\n$$\n\\begin{aligned}\na &= b + c \\\\\nd &= e - f\n\\end{aligned}\n$$\n';
      const { start, end } = getSelectionRange();
      replaceRange(start, end, tpl);
    },
    image: () => $('#fileInput').click(),
    'math-editor': () => openMathEditor()
  };

  $('#toolbar').addEventListener('click', (e) => {
    const btn = e.target.closest('.tool');
    if (!btn) return;
    const cmd = btn.dataset.cmd;
    if (COMMANDS[cmd]) { COMMANDS[cmd](); }
  });

  el.editor.addEventListener('input', renderDebounced);
  el.editor.addEventListener('scroll', syncScrollFromEditor);

  el.editor.addEventListener('keydown', (e) => {
    const meta = e.ctrlKey || e.metaKey;
    if (!meta) {
      if (e.key === 'Tab') {
        e.preventDefault();
        const { start, end } = getSelectionRange();
        replaceRange(start, end, '  ');
      }
      return;
    }
    const k = e.key.toLowerCase();
    if (k === 'b') { e.preventDefault(); COMMANDS.bold(); }
    else if (k === 'i') { e.preventDefault(); COMMANDS.italic(); }
    else if (k === 'k') { e.preventDefault(); COMMANDS.link(); }
    else if (k === 's') {
      e.preventDefault();
      saveDoc();
      clearTimeout(draftSaveTimer);
      flushDraftToDisk();
      toast('已保存（浏览器 + drafts/current.md）');
    }
  });

  // 粘贴图片
  el.editor.addEventListener('paste', async (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind === 'file' && /^image\//.test(item.type)) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (!files.length) return;
    e.preventDefault();
    for (const f of files) await handleImageFile(f);
  });

  /* ================================================================
   * 6. 滚动同步
   * ================================================================ */

  let syncLock = 0;

  function syncScrollFromEditor() {
    if (state.settings.view !== 'split') return;
    if (Date.now() < syncLock) return;
    const ta = el.editor;
    const ratio = ta.scrollTop / Math.max(1, ta.scrollHeight - ta.clientHeight);
    el.previewScroll.scrollTop = ratio * (el.previewScroll.scrollHeight - el.previewScroll.clientHeight);
  }

  el.previewScroll.addEventListener('scroll', () => {
    if (state.settings.view !== 'split') return;
    if (Date.now() < syncLock) return;
    const ps = el.previewScroll;
    const ratio = ps.scrollTop / Math.max(1, ps.scrollHeight - ps.clientHeight);
    syncLock = Date.now() + 80;
    el.editor.scrollTop = ratio * (el.editor.scrollHeight - el.editor.clientHeight);
  });

  /* ================================================================
   * 7. 图床
   * ================================================================ */

  async function checkServer() {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      const data = await res.json();
      state.serverOk = Boolean(data.ok);
      el.serverBadge.textContent = '图床就绪';
      el.serverBadge.className = 'badge ok';
      el.imgbedPath.textContent = data.imageDir || '';
      el.imgbedPath.title = data.imageDir || '';
      return true;
    } catch (e) {
      state.serverOk = false;
      el.serverBadge.textContent = '图床离线';
      el.serverBadge.className = 'badge err';
      return false;
    }
  }

  async function uploadBlob(blob, filename) {
    if (!state.serverOk) throw new Error('图床服务未连接');
    const res = await fetch('/api/upload?name=' + encodeURIComponent(filename || 'image.png'), {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'application/octet-stream' },
      body: blob
    });
    const data = await res.json().catch(() => ({ ok: false, error: '响应解析失败' }));
    if (!res.ok || !data.ok) throw new Error(data.error || ('上传失败 HTTP ' + res.status));
    return data;
  }

  /** 从本地图床地址解析文件名 */
  function nameFromLocalUrl(url) {
    const m = String(url).match(/\/images\/([^/?#]+)$/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  /** 把接口错误包装成带 errcode / quota 标记的 Error */
  function makeUploadError(data, status) {
    const err = new Error((data && data.error) || ('上传失败 HTTP ' + status));
    err.errcode = (data && data.errcode) || 0;
    err.quota = Boolean(data && data.quota) || err.errcode === 45009;
    return err;
  }

  /** 把图片二进制直接上传到公众号，返回 mmbiz.qpic.cn 直链 */
  async function uploadToWechat(blob, filename) {
    if (state.quotaHit) {
      throw makeUploadError({ error: '接口日配额已用尽，已停止后续上传', errcode: 45009, quota: true }, 429);
    }
    const res = await fetch('/api/wechat/upload?name=' + encodeURIComponent(filename || 'image.png'), {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'image/png' },
      body: blob
    });
    const data = await res.json().catch(() => ({ ok: false, error: '响应解析失败' }));
    if (!res.ok || !data.ok) {
      const err = makeUploadError(data, res.status);
      if (err.quota) state.quotaHit = true;
      throw err;
    }
    return data.url;
  }

  /**
   * 把图片二进制直接上传到知乎图床（zhihu_obsidian 的 MD5 + OSS 管线），
   * 返回 { url, original_src, watermark_src, watermark, width, height, ext }
   */
  async function uploadToZhihu(blob, filename) {
    const res = await fetch('/api/zhihu/upload?name=' + encodeURIComponent(filename || 'image.png'), {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'image/png' },
      body: blob
    });
    const data = await res.json().catch(() => ({ ok: false, error: '响应解析失败' }));
    if (!res.ok || !data.ok) throw new Error(data.error || ('上传失败 HTTP ' + res.status));
    return {
      url: data.url,
      original_src: data.original_src || data.url,
      watermark_src: data.watermark_src || data.url,
      watermark: data.watermark || 'normal',
      width: Number(data.width) || 0,
      height: Number(data.height) || 0,
      ext: data.ext || 'png'
    };
  }

  /** 把外部公网图片 URL 交给后端抓取并上传到知乎图床，避免防盗链 */
  async function uploadUrlToZhihu(remoteUrl) {
    const res = await fetch('/api/zhihu/upload?url=' + encodeURIComponent(remoteUrl), {
      method: 'POST'
    });
    const data = await res.json().catch(() => ({ ok: false, error: '响应解析失败' }));
    if (!res.ok || !data.ok) throw new Error(data.error || ('外链转传失败 HTTP ' + res.status));
    return {
      url: data.url,
      original_src: data.original_src || data.url,
      watermark_src: data.watermark_src || data.url,
      watermark: data.watermark || 'normal',
      width: Number(data.width) || 0,
      height: Number(data.height) || 0,
      ext: data.ext || 'png'
    };
  }

  /** 可选：把本地图床地址换成公众号直链（mmbiz.qpic.cn） */
  async function resolveImageUrl(localUrl, name, failures) {
    if (!state.settings.wechatDirect || !state.wechatConfigured || !name) return localUrl;
    if (state.wechatUrlCache.has(name)) return state.wechatUrlCache.get(name);
    if (state.quotaHit) {
      if (failures) failures.push(name + '：接口配额已用尽，已跳过');
      return localUrl;
    }
    try {
      const res = await fetch('/api/wechat/upload?name=' + encodeURIComponent(name), { method: 'POST' });
      const data = await res.json();
      if (data.ok && data.url) {
        state.wechatUrlCache.set(name, data.url);
        return data.url;
      }
      const err = makeUploadError(data, res.status);
      if (err.quota) state.quotaHit = true;
      if (failures) failures.push(name + '：' + err.message);
      console.warn('公众号图片上传失败：', err.message);
    } catch (e) {
      if (failures) failures.push(name + '：' + e.message);
      console.warn('公众号图片上传异常：', e.message);
    }
    return localUrl;
  }

  function blobToDataURL(blob) {    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  async function handleImageFile(file) {
    const { start, end } = getSelectionRange();
    try {
      if (!state.serverOk) {
        const dataURL = await blobToDataURL(file);
        replaceRange(start, end, '\n![' + (file.name || '图片') + '](' + dataURL + ')\n');
        toast('图床离线，已内嵌为 base64（可能影响公众号显示）', 'error');
        return;
      }
      const data = await uploadBlob(file, file.name);
      const alt = (file.name || '图片').replace(/\.[^.]+$/, '');
      // 写入相对路径，换端口 / 换主机 / 局域网访问都不会失效；
      // 复制到公众号时再由管线补全为完整地址
      replaceRange(start, end, '\n![' + alt + '](images/' + data.name + ')\n');
      toast('图片已上传：' + data.name);
      refreshImages();
    } catch (err) {
      toast('上传失败：' + err.message, 'error');
    }
  }

  async function refreshImages() {
    if (!state.serverOk) {
      el.imgGrid.innerHTML = '';
      el.imgEmpty.style.display = 'block';
      el.imgEmpty.textContent = '图床服务未连接，请先运行 node server.js';
      return;
    }
    try {
      const res = await fetch('/api/images', { cache: 'no-store' });
      const data = await res.json();
      const list = (data.images || []);
      el.imgCount.textContent = list.length + ' 张';
      el.imgEmpty.style.display = list.length ? 'none' : 'block';
      el.imgEmpty.textContent = '图床暂无图片';
      el.imgGrid.innerHTML = list.map((img) => (
        '<div class="img-card" data-url="' + escapeHtml(img.url) + '" data-name="' + escapeHtml(img.name) + '">' +
        '<img src="' + escapeHtml(img.url) + '" loading="lazy" alt="' + escapeHtml(img.name) + '" />' +
        '<div class="ops">' +
        '<button data-act="insert" title="插入到编辑器">插入</button>' +
        '<button data-act="copy" title="复制链接">链接</button>' +
        '<button data-act="del" class="del" title="删除">删除</button>' +
        '</div></div>'
      )).join('');
    } catch (err) {
      toast('读取图床失败：' + err.message, 'error');
    }
  }

  el.imgGrid.addEventListener('click', async (e) => {
    const card = e.target.closest('.img-card');
    if (!card) return;
    const btn = e.target.closest('button');
    const url = card.dataset.url;
    const name = card.dataset.name;
    const act = btn ? btn.dataset.act : 'insert';

    if (act === 'insert') {
      const { start, end } = getSelectionRange();
      replaceRange(start, end, '\n![' + name.replace(/\.[^.]+$/, '') + '](images/' + name + ')\n');
      toast('已插入图片');
    } else if (act === 'copy') {
      try {
        await navigator.clipboard.writeText(url);
        toast('链接已复制');
      } catch (err) { toast('复制失败', 'error'); }
    } else if (act === 'del') {
      if (!confirm('确认删除该图片？')) return;
      try {
        const res = await fetch('/api/images/' + encodeURIComponent(name), { method: 'DELETE' });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '删除失败');
        // 删除后清空公式图缓存，避免引用失效地址
        state.mathUploadCache.clear();
        state.wechatUrlCache.clear();
        try { localStorage.removeItem(LS_MATHURL); } catch (e) { /* ignore */ }
        refreshImages();
        toast('已删除');
      } catch (err) { toast('删除失败：' + err.message, 'error'); }
    }
  });

  el.uploadZone.addEventListener('click', () => el.fileInput.click());
  el.fileInput.addEventListener('change', async () => {
    const files = Array.from(el.fileInput.files || []);
    el.fileInput.value = '';
    for (const f of files) await handleImageFile(f);
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    el.uploadZone.addEventListener(evt, (e) => {
      e.preventDefault();
      el.uploadZone.classList.add('hover');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    el.uploadZone.addEventListener(evt, () => el.uploadZone.classList.remove('hover'));
  });

  // 全局拖拽上传
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    dragDepth++;
    el.dropOverlay.classList.add('show');
  });
  window.addEventListener('dragover', (e) => { e.preventDefault(); });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) el.dropOverlay.classList.remove('show');
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    el.dropOverlay.classList.remove('show');
    const files = Array.from((e.dataTransfer && e.dataTransfer.files) || [])
      .filter((f) => /^image\//.test(f.type));
    if (!files.length) return;
    for (const f of files) await handleImageFile(f);
  });

  /* ================================================================
   * 8. 公式栅格化（SVG → PNG）
   * ================================================================ */

  /**
   * 测量 SVG 的固有尺寸。
   * 不能直接用 getBoundingClientRect：预览里公式被 max-width 压缩时，
   * 量到的是压缩后的尺寸，会让导出的公式图又小又糊。
   */
  function measureSvgIntrinsic(svgEl) {
    const clone = svgEl.cloneNode(true);
    clone.style.maxWidth = 'none';
    clone.style.width = 'auto';
    clone.style.height = 'auto';
    clone.style.display = 'block';
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;left:-99999px;top:0;width:auto;max-width:none;visibility:hidden;';
    box.appendChild(clone);
    document.body.appendChild(box);
    const r = clone.getBoundingClientRect();
    document.body.removeChild(box);
    if (r.width > 0 && r.height > 0) return { w: r.width, h: r.height };
    const vb = svgEl.viewBox && svgEl.viewBox.baseVal;
    const fs = parseFloat(getComputedStyle(svgEl).fontSize) || 16;
    if (vb && vb.width) return { w: (vb.width / 1000) * fs, h: (vb.height / 1000) * fs };
    return { w: 0, h: 0 };
  }

  function svgToPng(svgEl, scale) {
    scale = scale || 2;
    return new Promise((resolve, reject) => {
      const size = measureSvgIntrinsic(svgEl);
      const w = size.w, h = size.h;
      if (!w || !h) return reject(new Error('无法测量公式尺寸'));

      // 限制最大像素，避免超长公式生成过大图片
      const maxPx = 2400;
      const s = Math.min(scale, maxPx / Math.max(w, h));

      const clone = svgEl.cloneNode(true);
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      clone.setAttribute('width', String(w));
      clone.setAttribute('height', String(h));
      const color = getComputedStyle(svgEl).color || '#333333';
      clone.setAttribute('style', 'color:' + color + ';vertical-align:baseline;max-width:none;');

      const xml = new XMLSerializer().serializeToString(clone);
      const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
      const img = new Image();
      img.onload = () => {
        const pad = 2; // 安全边距，避免根号横线、积分号等被裁切
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.ceil((w + pad * 2) * s));
        canvas.height = Math.max(1, Math.ceil((h + pad * 2) * s));
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, pad * s, pad * s, w * s, h * s);
        resolve({
          dataURL: canvas.toDataURL('image/png'),
          width: w + pad * 2,
          height: h + pad * 2,
          pad: pad
        });
      };
      img.onerror = () => reject(new Error('公式 SVG 栅格化失败'));
      img.src = url;
    });
  }

  /**
   * 表格转图片（宽表格在手机上会被挤成竖排，转 PNG 后等比缩放更易读）。
   * 具体绘制交给 table-shot.js 的 Canvas 2D 实现：
   * 旧实现用 textContent 拼 SVG <text>，单元格里的公式图片会被整片丢掉，
   * 且溢出文字会被相邻单元格底色覆盖，因此整体重写。
   */
  async function renderTableToPng(tableEl) {
    if (!window.WxTableShot) return null;
    return window.WxTableShot.toPng(tableEl, {
      theme: state.settings.theme,
      fontSize: state.settings.fontSize,
      lineHeight: state.settings.lineHeight,
      accent: state.settings.accent,
      scale: 2
    });
  }

  function dataURLtoBlob(dataURL) {    const parts = String(dataURL).split(',');
    const mime = (parts[0].match(/:(.*?);/) || [])[1] || 'image/png';
    const bin = atob(parts[1]);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function hashString(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  /* ================================================================
   * 9. 复制管线：样式内联
   * ================================================================ */

  const INHERITED_PROPS = new Set([
    'color', 'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant',
    'letter-spacing', 'line-height', 'text-align', 'text-indent', 'text-transform',
    'white-space', 'word-break', 'overflow-wrap', 'word-spacing', 'list-style-type',
    'list-style-position', 'visibility', 'direction'
  ]);

  const STYLE_PROPS = [
    'color', 'background-color',
    'font-family', 'font-size', 'font-weight', 'font-style',
    'letter-spacing', 'line-height',
    'text-align', 'text-indent', 'text-transform', 'text-decoration-line',
    'white-space', 'word-break', 'overflow-wrap',
    'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
    'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
    'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
    'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
    'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
    'border-top-left-radius', 'border-top-right-radius',
    'border-bottom-right-radius', 'border-bottom-left-radius',
    'vertical-align', 'list-style-type', 'list-style-position',
    'max-width'
  ];

  const KEEP_ATTRS = new Set(['src', 'alt', 'href', 'title', 'colspan', 'rowspan', 'style']);

  /**
   * 知乎的正文排版由它自己的样式表接管，字体族 / 最大宽度 / 换行策略
   * 强行内联只会被忽略或产生冲突，这里直接跳过。
   */
  const ZHIHU_SKIP_PROPS = new Set([
    'font-family', 'max-width', 'white-space', 'word-break', 'overflow-wrap'
  ]);

  /** 行内元素不需要外边距，知乎会把它们当噪音，顺带也能减小正文体积 */
  const INLINE_TAGS = new Set([
    'a', 'span', 'strong', 'em', 'b', 'i', 'u', 's', 'del', 'mark',
    'code', 'sub', 'sup', 'small', 'kbd', 'abbr', 'img', 'br'
  ]);

  /**
   * 把计算样式压缩成一条行内 style 字符串。
   * 规则：继承属性与父级相同则省略；不存在的边框、透明背景不输出。
   */
  function styleToString(cs, parentCs, tagName, skipProps, dropInlineMargin) {
    const parts = [];
    const push = (p, v) => { if (v) parts.push(p + ':' + v); };

    const borderAlive = {};
    ['top', 'right', 'bottom', 'left'].forEach((side) => {
      const w = cs.getPropertyValue('border-' + side + '-width');
      const st = cs.getPropertyValue('border-' + side + '-style');
      borderAlive[side] = st !== 'none' && st !== 'hidden' && parseFloat(w) > 0;
    });

    const decoLine = cs.getPropertyValue('text-decoration-line');
    const bg = cs.getPropertyValue('background-color');
    const bgTransparent = !bg || bg === 'transparent' || /^rgba\(\s*0,\s*0,\s*0,\s*0\s*\)$/.test(bg);

    const NO_MARGIN_TAGS = { tr: 1, thead: 1, tbody: 1, td: 1, th: 1 };

    for (const prop of STYLE_PROPS) {
      if (skipProps && skipProps.has(prop)) continue;
      if (dropInlineMargin && prop.indexOf('margin') === 0 && INLINE_TAGS.has(tagName)) continue;
      const bm = prop.match(/^border-(top|right|bottom|left)-(width|style|color)$/);
      if (bm && !borderAlive[bm[1]]) continue;
      if (prop === 'background-color' && bgTransparent) continue;
      if (prop === 'text-decoration-line' && decoLine === 'none') continue;
      if (prop.indexOf('margin') === 0 && NO_MARGIN_TAGS[tagName]) continue;

      const val = cs.getPropertyValue(prop);
      if (!val) continue;
      if (val === 'none' || val === 'normal' || val === 'auto' && prop !== 'margin-top') {
        if (val === 'auto' && prop.indexOf('margin') === 0) { push(prop, 'auto'); }
        continue;
      }
      if (prop.startsWith('padding') && val === '0px') continue;
      if (prop.indexOf('border') === 0 && (val === '0px' || val === 'none')) continue;
      if (prop === 'text-indent' && val === '0px') continue;
      if (prop === 'vertical-align' && val === 'baseline') continue;
      if (prop === 'list-style-type' && val === 'disc' && tagName !== 'ul') continue;
      if (INHERITED_PROPS.has(prop) && parentCs && val === parentCs.getPropertyValue(prop)) continue;
      push(prop, val);
    }
    return parts.join(';');
  }

  function inlineStyles(root, parentCs, skipProps, dropInlineMargin) {
    const walk = (node, parent) => {
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style') return;

      const cs = window.getComputedStyle(node);
      if (tag === 'img' && node.hasAttribute('data-keep-style')) {
        // 公式图尺寸由栅格化结果决定，不能被通用样式覆盖
        return;
      }
      const str = styleToString(cs, parent, tag, skipProps, dropInlineMargin);
      if (str) node.setAttribute('style', str);
      else node.removeAttribute('style');

      Array.from(node.children).forEach((child) => walk(child, cs));
    };
    // 顶层元素必须自带继承属性：粘贴目标（公众号 / 知乎）的默认字号与预览不同，
    // 一旦省略，正文字号、行高、颜色就会被目标编辑器的默认值覆盖。
    Array.from(root.children).forEach((child) => walk(child, null));
  }

  /**
   * 微信公众号编辑器的两条重写规则（用保存下来的后台 HTML 实测，2026-11-17）：
   *
   * 1) 块以图片开头（`<li><img>：文字</li>`）时，编辑器会把图片转成独立图片块
   *    `<section nodeleaf=""><img><br></section>`，后面的文字就换行了；
   *    同页里「文字在前、图片在后」的段落（`<p>…&nbsp;<img>，…`）图片仍是行内。
   *    所以在这些块最前面补一个不换行空格，让图片不再是行内内容的第一个节点。
   * 2) 裸文本节点会被包成块级 <section>，而**没有 style 的 span 会被剥掉**，
   *    只有带 style 的 span 能保住行内排版 → 给 li 下的裸文本套一层 span。
   *
   * 只用于公众号输出。
   */
  function wrapListTextForWechat(root) {
    $$('li', root).forEach((li) => {
      Array.from(li.childNodes).forEach((node) => {
        if (node.nodeType !== 3 || !node.nodeValue || !node.nodeValue.trim()) return;
        const span = document.createElement('span');
        span.setAttribute('style', 'display:inline');
        node.parentNode.insertBefore(span, node);
        span.appendChild(node);
      });
    });
    // 顺序很关键：先包 span、再补不换行空格，这样块开头是真正的文本节点，
    // 微信对「以裸文本开头的 li」不会做块级重写。
    $$('li, p', root).forEach((block) => {
      const first = block.firstChild;
      if (first && first.nodeType === 1 && first.tagName === 'IMG' && (block.textContent || '').trim()) {
        block.insertBefore(document.createTextNode('\u00A0'), first);
      }
    });
  }

  /**
   * 公众号编辑器只认有限的一批标签，其余标签可能被直接丢弃。
   * 这里把语义标签替换成 section / span，样式已经内联，不会丢效果。
   */
  const TAG_MAP = {
    div: 'section',
    figure: 'section',
    figcaption: 'section',
    mark: 'span',
    del: 'span',
    s: 'span',
    ins: 'span'
  };

  /**
   * 知乎走的是标准 HTML 语义（对齐 zimya/zhihu_obsidian 的 custom_render.ts）：
   * h1 降为 h2，h4/h5/h6 在 adaptForZhihu 中转为 <p><strong>，
   * figure 在 prepareZhihuImages 中展开为 img[data-caption]。
   */
  const TAG_MAP_ZHIHU = {
    figure: 'p',
    figcaption: 'span',
    h1: 'h2',
    mark: 'span',
    ins: 'span'
  };

  /** 知乎原生 Draft.js 编辑器识别的自定义属性集合（来自 zhihu_obsidian） */
  const ZHIHU_KEEP_ATTRS = new Set([
    'eeimg', 'lang',
    'data-caption', 'data-size', 'data-rawwidth', 'data-rawheight',
    'data-watermark', 'data-original-src', 'data-watermark-src', 'data-private-watermark-src',
    'data-draft-node', 'data-draft-type', 'data-draft-title', 'data-draft-cover',
    'data-text', 'data-url', 'data-numero', 'data-hash'
  ]);

  function cleanAttributes(root, options) {
    const opts = options || {};
    const tagMap = opts.tagMap || TAG_MAP;
    const keepClassOn = opts.keepClassOn || null;
    const keepAttrs = opts.keepAttrs || null;
    const walk = (node) => {
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();
      Array.from(node.attributes).forEach((attr) => {
        const name = attr.name.toLowerCase();
        if (KEEP_ATTRS.has(name)) return;
        if (keepAttrs && keepAttrs.has(name)) return;
        // 代码块的语言标记要留着，知乎靠它决定是否高亮
        if (name === 'class' && keepClassOn && keepClassOn.has(tag)) return;
        node.removeAttribute(attr.name);
      });
      const mapped = tagMap[tag];
      if (mapped) {
        const next = document.createElement(mapped);
        Array.from(node.attributes).forEach((a) => next.setAttribute(a.name, a.value));
        while (node.firstChild) next.appendChild(node.firstChild);
        node.parentNode.replaceChild(next, node);
        cleanAttributes(next, options);
        return;
      }
      Array.from(node.children).forEach(walk);
    };
    Array.from(root.children).forEach(walk);
  }

  /* ================================================================
   * 10. 复制管线：组装
   * ================================================================ */

  /**
   * 组装可粘贴的正文 HTML。
   *
   *   target = 'wechat'：公众号管线（div→section、图片上传微信图床、宽表格栅格化）
   *   target = 'zhihu' ：知乎管线（保留语义标签与原生表格、图片内嵌 base64、
   *                      代码块交给知乎自己的高亮、h1 降为 h2）
   *
   * 两条管线的排版源头是同一个预览 DOM，因此主题、字号、行高完全一致。
   */
  async function buildArticleHTML(options) {
    const opts = options || {};
    const isZhihu = opts.target === 'zhihu';
    const report = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
    const settings = state.settings;
    const previewWidth = el.preview.clientWidth || 677;
    const failures = [];   // 收集图片上传失败，复制结束后统一提示
    const useWechat = !isZhihu && settings.wechatDirect && state.wechatConfigured;

    // 知乎的标题是独立输入框，先从正文里取出来
    const titleInfo = isZhihu ? extractArticleTitle() : { text: '', fromH1: false };

    // 知乎默认不走栅格化：改用知乎自己的公式渲染接口，省掉上传也避免破图
    const needRaster = settings.mathImage && (!isZhihu || settings.zhihuMathMode === 'png');

    // 量原图宽度前先确保图片加载完，否则 naturalWidth 为 0 会漏判宽图
    await waitImages(el.preview);

    // 记录原图宽度：步骤 5 会把 src 换成图床地址，之后就量不到原始尺寸了。
    // 必须从「已经加载好的预览 DOM」里取，克隆体里的 img 可能还没加载完。
    $$('img', el.preview).forEach((im) => {
      const w = im.naturalWidth || 0;
      if (w) im.setAttribute('data-natw', String(w));
    });

    // --- 步骤 1：先把预览中的公式栅格化为 PNG，得到替换映射 ---
    const mathNodes = $$('.wx-math', el.preview);
    const replacements = new Map();

    if (needRaster) {
      for (const node of mathNodes) {
        const svg = node.querySelector('svg');
        if (!svg) continue;
        const tex = node.getAttribute('data-tex') || '';
        const display = node.getAttribute('data-display') === '1';
        try {
          // 只做栅格化，先保留 data URL。
          // 上传统一放到步骤 5：宽表格要先把单元格内容（data URL）画进 canvas，
          // 若这里就换成 mmbiz 远程地址，跨域图片会污染画布导致 toDataURL 抛错。
          const png = await svgToPng(svg, 3);

          // 计算基线对齐（减去底部安全边距）
          const vaStr = svg.style.verticalAlign || '';
          const vaEx = parseFloat(vaStr);
          const fsPx = parseFloat(getComputedStyle(node).fontSize) || 16;
          const vaPx = (isNaN(vaEx) ? 0 : vaEx * fsPx * 0.5) - png.pad;

          replacements.set(node, {
            display,
            dataURL: png.dataURL,
            width: Math.max(1, Math.round(png.width)),
            height: Math.max(1, Math.round(png.height)),
            vaPx: vaPx
          });
        } catch (err) {
          console.warn('公式转换失败：', tex, err);
        }
      }
    }

    // 为预览中的每个公式节点打上序号，防止克隆体中部分公式表格被转换移除后下标错位
    mathNodes.forEach((node, idx) => node.setAttribute('data-math-idx', String(idx)));

    // --- 步骤 2：克隆预览内容，先处理知乎含公式表格，再替换剩余公式节点 ---
    const clone = el.preview.cloneNode(true);

    // 知乎：参考 zhihu_obsidian (src/math_table.ts)，知乎原生表格不支持单元格内公式，
    // 在公式节点被替换前先把「含公式的表格」转为 LaTeX \begin{array} 块级公式（eeimg="2"）
    if (isZhihu && settings.zhihuMathTable && settings.zhihuMathMode === 'equation') {
      await convertZhihuMathTables(clone, report);
    }

    const cloneMathNodes = $$('.wx-math', clone);
    cloneMathNodes.forEach((node) => {
      const tex = node.getAttribute('data-tex') || '';
      const display = node.getAttribute('data-display') === '1';
      const idx = Number(node.getAttribute('data-math-idx') || '0');

      // 知乎：默认换成知乎原生公式标签（eeimg="1"/"2" + //www.zhihu.com/equation），或退成纯 LaTeX 文本
      if (isZhihu && settings.zhihuMathMode !== 'png') {
        const parentTag = node.parentElement ? node.parentElement.tagName.toLowerCase() : '';
        node.parentNode.replaceChild(makeZhihuMath(tex, display, settings.zhihuMathMode, parentTag), node);
        return;
      }

      const origin = mathNodes[idx];
      const rep = replacements.get(origin);
      const img = document.createElement('img');
      if (rep) {
        img.setAttribute('src', rep.dataURL);
        img.setAttribute('alt', node.getAttribute('data-tex') || '');
        img.setAttribute('data-keep-style', '1');
        img.setAttribute('data-math-img', '1');
        img.style.width = rep.width + 'px';
        img.style.maxWidth = '100%';
        if (rep.display) {
          img.style.display = 'block';
          img.style.height = 'auto';
          img.style.margin = '0.9em auto';
        } else {
          img.style.display = 'inline-block';
          img.style.height = rep.height + 'px';
          // 与 MathJax SVG 的 vertical-align 保持同号，实现基线对齐
          img.style.verticalAlign = rep.vaPx.toFixed(2) + 'px';
          img.style.margin = '0';
        }
      } else {
        // 未转图：知乎降级成带 $ 定界符的 LaTeX，方便直接丢进公式编辑器；
        // 公众号保留 TeX 源码（避免信息丢失）
        if (isZhihu) {
          const parentTag = node.parentElement ? node.parentElement.tagName.toLowerCase() : '';
          node.parentNode.replaceChild(makeZhihuMath(tex, display, 'latex', parentTag), node);
          return;
        }
        const span = document.createElement('span');
        span.textContent = node.getAttribute('data-tex') || '';
        img.replaceWith(span);
        return;
      }
      node.parentNode.replaceChild(img, node);
    });

    // 知乎：首个一级标题已经变成文章标题，正文里不再重复出现
    if (isZhihu && settings.zhihuTitleFromH1 && titleInfo.fromH1) {
      const firstH1 = clone.querySelector('h1');
      if (firstH1) firstH1.remove();
    }

    // --- 步骤 3：把内容放进隐藏舞台，让 CSS 生效以便读取计算样式 ---
    const stage = document.createElement('div');
    stage.setAttribute('aria-hidden', 'true');
    stage.id = 'wx-stage';
    stage.style.cssText = 'position:fixed;left:-99999px;top:0;visibility:hidden;pointer-events:none;';

    const wrapper = document.createElement('article');
    wrapper.className = 'preview-content';
    wrapper.setAttribute('data-theme', settings.theme);
    if (settings.accent) wrapper.style.setProperty('--wx-accent', settings.accent);
    wrapper.style.setProperty('--wx-font-size', settings.fontSize + 'px');
    wrapper.style.setProperty('--wx-line-height', String(settings.lineHeight));
    wrapper.style.width = previewWidth + 'px';
    wrapper.innerHTML = clone.innerHTML;

    stage.appendChild(wrapper);
    document.body.appendChild(stage);

    // --- 步骤 4：宽表格转图片 ---
    // 列数多的表格在手机上会被压成竖排文字，转图后等比缩放更易读
    const tableToImage = isZhihu ? settings.zhihuTableImage : settings.tableImage;
    if (tableToImage) {
      const containerW = wrapper.clientWidth || previewWidth;
      const tables = $$('table', wrapper);
      for (let ti = 0; ti < tables.length; ti++) {
        const table = tables[ti];
        report({ phase: 'table', done: ti, total: tables.length });
        try {
          const shot = await renderTableToPng(table);
          if (!shot) continue;
          // 自然宽度轻微超出时，靠单元格换行即可容纳，不必转图；
          // 知乎正文更宽，容忍度可以放宽一些
          if (shot.width <= containerW * (isZhihu ? 1.5 : 1.15)) continue;
          if (shot.height > 2600) continue;             // 极端高的表格转图反而难读

          let src = '';
          if (isZhihu) {
            // 知乎没有可用的图床，直接内嵌，粘贴时由知乎自己上传
            src = shot.dataURL;
          } else {
            const shotBlob = dataURLtoBlob(shot.dataURL);
            const shotName = 'table-' + hashString(shot.dataURL.slice(0, 3000) + shot.width) + '.png';
            if (useWechat) {
              try {
                src = await uploadToWechat(shotBlob, shotName);
              } catch (e) {
                failures.push('表格：' + e.message);
              }
            } else if (state.serverOk) {
              try {
                const up = await uploadBlob(shotBlob, shotName);
                src = up.url;
              } catch (e) {
                failures.push('表格：' + e.message);
              }
            }
          }

          // 上传失败时保留原生表格：把 data URI 塞进正文公众号显示不出来，
          // 原生表格至少文字与公式图还能正常渲染
          if (!src) {
            if (state.quotaHit) break;
            continue;
          }

          const img = document.createElement('img');
          img.setAttribute('src', src);
          img.setAttribute('alt', '表格');
          img.setAttribute('data-keep-style', '1');
          img.style.width = shot.width + 'px';
          img.style.maxWidth = '100%';
          img.style.height = 'auto';
          img.style.display = 'block';
          img.style.margin = '1.2em auto';
          table.parentNode.replaceChild(img, table);
        } catch (err) {
          console.warn('表格转图失败：', err);
        }
      }
    }

    // --- 步骤 5：图片资源处理（相对路径绝对化 / data: → 图床直链 / 可选转素材库）---
    // 知乎走另一条路：本地图片必须换成公网直链，否则知乎服务器抓不到
    if (isZhihu) await prepareZhihuImages(wrapper, report, failures);

    // 相对路径（如 images/Figure_1_1.png）在公众号里无法解析，必须先补成完整地址
    // （注意保留知乎公式图的 //www.zhihu.com/... 协议相对地址）
    for (const img of $$('img', wrapper)) {
      const src = img.getAttribute('src') || '';
      if (src && !/^(https?:|\/\/|data:|blob:)/i.test(src)) {
        try {
          img.setAttribute('src', new URL(src, location.href).href);
        } catch (e) { /* 保留原值 */ }
      }
    }

    // 内嵌图片与公式图统一在这里上传：
    // 公式图必须先以 data URL 参与步骤 4 的表格栅格化，之后才能换成远程地址。
    if (!isZhihu && (useWechat || (settings.imgUpload && state.serverOk))) {
      const uploaded = new Map();          // dataURL → 远程地址（同一次复制内去重）
      const allImgs = $$('img', wrapper);
      const dataImgs = allImgs.filter((img) => {
        const src = img.getAttribute('src') || '';
        if (!src.startsWith('data:')) return false;
        const isMath = img.hasAttribute('data-math-img');
        return isMath || (settings.imgUpload && state.serverOk);
      });
      const uniqueTotal = new Set(dataImgs.map((img) => img.getAttribute('src'))).size;
      let done = 0;

      for (const img of dataImgs) {
        const src = img.getAttribute('src') || '';
        const isMath = img.hasAttribute('data-math-img');

        if (uploaded.has(src)) {
          img.setAttribute('src', uploaded.get(src));
          continue;
        }
        report({ phase: 'image', done: done, total: uniqueTotal });
        try {
          const blob = dataURLtoBlob(src);
          const nm = 'img-' + hashString(src.slice(0, 2000)) + '.png';
          const url = useWechat ? await uploadToWechat(blob, nm) : (await uploadBlob(blob, nm)).url;
          uploaded.set(src, url);
          img.setAttribute('src', url);
          done++;
          report({ phase: 'image', done: done, total: uniqueTotal });
        } catch (e) {
          const label = isMath ? ('公式「' + (img.getAttribute('alt') || '').slice(0, 20) + '」') : '内嵌图片';
          failures.push(label + '：' + e.message);
          // 配额耗尽：后续图片必然全部失败，立即停下，避免几十条无意义的失败记录
          if (state.quotaHit) break;
        }
      }
    }

    if (useWechat) {
      for (const img of $$('img', wrapper)) {
        const src = img.getAttribute('src') || '';
        const nm = nameFromLocalUrl(src);
        if (nm) {
          const url = await resolveImageUrl(src, nm, failures);
          if (url !== src) img.setAttribute('src', url);
          if (state.quotaHit) break;
        }
      }
    }

    // --- 步骤 6：样式内联 ---
    const rootCs = window.getComputedStyle(wrapper);
    const keepStyle = isZhihu ? settings.zhihuKeepStyle : true;
    if (keepStyle) {
      inlineStyles(wrapper, rootCs, isZhihu ? ZHIHU_SKIP_PROPS : null, isZhihu);
      // 根节点需要显式字体族/字号/行高/颜色
      wrapper.setAttribute('style', [
        'font-family:' + rootCs.fontFamily,
        'font-size:' + rootCs.fontSize,
        'line-height:' + rootCs.lineHeight,
        'color:' + rootCs.color,
        'letter-spacing:' + rootCs.letterSpacing,
        'word-break:break-word',
        'text-align:left',
        wrapper.getAttribute('style') || ''
      ].filter(Boolean).join(';'));
    } else {
      // 交给知乎原生排版：不写任何内联样式，粘贴后就是知乎自己的正文观感
      wrapper.removeAttribute('style');
    }

    // 图片自适应（公式图保留自身尺寸；知乎原生模式下不给 img 塞内联 style，对齐 zhihu_obsidian）
    const normStyle = (s) => s.replace(/;;+/g, ';').replace(/^;+/, '').replace(/;+$/, '');
    const setProp = (st, prop, val) => {
      const re = new RegExp('(^|;)\\s*' + prop + '\\s*:[^;]*', 'i');
      return re.test(st)
        ? st.replace(re, '$1' + prop + ':' + val)
        : (st ? st + ';' : '') + prop + ':' + val;
    };
    const boxW = wrapper.clientWidth || previewWidth;
    $$('img', wrapper).forEach((img) => {
      // 知乎原生公式图 <img eeimg="1|2" src="//www.zhihu.com/equation?tex=..."> 不带任何 style
      if (isZhihu && img.hasAttribute('eeimg')) {
        img.removeAttribute('style');
        return;
      }
      if (isZhihu && !keepStyle && !img.hasAttribute('data-keep-style')) {
        img.removeAttribute('style');
        return;
      }
      if (img.hasAttribute('data-keep-style')) {
        // 公式图 / 表格图尺寸由栅格化结果决定，只补一条 max-width 兜底
        let st = normStyle(img.getAttribute('style') || '');
        if (st.indexOf('max-width') === -1) st = setProp(st, 'max-width', '100%');
        // 表格图是块级元素、宽度可能超过正文（例如 823px），
        // 和普通宽图一样要显式改成 100%，否则公众号里右侧会被裁掉。
        // 公式图是行内的，宽度小，不能这么改。
        if (!img.hasAttribute('data-math-img')) {
          const w = parseFloat((st.match(/width\s*:\s*([\d.]+)px/i) || [])[1] || '0');
          if (w && w > boxW + 1) {
            st = setProp(st, 'width', '100%');
            st = setProp(st, 'height', 'auto');
          }
        }
        img.setAttribute('style', normStyle(st));
        return;
      }
      let st = normStyle(img.getAttribute('style') || '');
      const natW = Number(img.getAttribute('data-natw')) || img.naturalWidth || 0;

      // 只写 max-width:100% 是不够的：公众号会按原图宽度渲染，
      // 超出的部分被裁掉（1730px 宽的截图最明显，表现为「偏离中心、显示不全」）。
      // 所以统一改成块级 + 居中，比正文宽的图再显式写死 100% 宽。
      st = setProp(st, 'display', 'block');
      st = setProp(st, 'height', 'auto');
      st = setProp(st, 'max-width', '100%');
      st = setProp(st, 'margin-left', 'auto');
      st = setProp(st, 'margin-right', 'auto');
      if (natW && natW > boxW + 1) st = setProp(st, 'width', '100%');

      img.setAttribute('style', normStyle(st));
    });

    // 知乎专用调整：对齐 zimya/zhihu_obsidian 的 custom_render.ts
    if (isZhihu) adaptForZhihu(wrapper, keepStyle);

    // --- 步骤 7：清理属性、标签降级 ---
    if (isZhihu) {
      cleanAttributes(wrapper, {
        tagMap: TAG_MAP_ZHIHU,
        keepClassOn: new Set(['a']),
        keepAttrs: ZHIHU_KEEP_ATTRS
      });
      removeZhihuBlockNewlines(wrapper);
    } else {
      cleanAttributes(wrapper);
      wrapListTextForWechat(wrapper);
    }

    const html = wrapper.innerHTML;

    // 知乎：图注里带公式的图片，剪贴板里额外带上「图片 + 公式图注」块。
    // 块在 prep 阶段存进 <template>（见 prepareZhihuImages），这里取出来拼进剪贴板后丢弃。
    let clipboardHtml = html;
    let zhihuCaptionBlocks = 0;
    if (isZhihu) {
      const stash = document.getElementById('wx-zhihu-caption-stash');
      let blocks = [];
      if (stash) {
        // template 不会被 adaptForZhihu 处理，块里的 LaTeX 必须在这里转成知乎原生公式节点。
        // makeZhihuMath 的第四参是 parentTag，传 'p' 才会返回行内 <img>，
        // 否则 display 时会被包成 <p>，粘进知乎又是一段独立公式。
        $$('span.math-inline, div.math-block', stash.content).forEach((el) => {
          const tex = (el.getAttribute('data-tex') || '').trim();
          if (!tex) return;
          el.replaceWith(makeZhihuMath(tex, false, 'equation', 'p'));
        });
        blocks = $$('[data-zhihu-caption-block]', stash.content);
        zhihuCaptionBlocks = blocks.length;
        if (blocks.length) clipboardHtml = html + blocks.map((b) => b.outerHTML).join('');
        stash.remove();
      }
    }

    document.body.removeChild(stage);
    return {
      html: html,
      clipboardHtml: clipboardHtml,
      zhihuCaptionBlocks: zhihuCaptionBlocks,
      failures: failures,
      title: titleInfo.text,
      bytes: html.length
    };
  }

  /** 兼容旧调用：公众号管线 */
  function buildWechatHTML(onProgress) {
    return buildArticleHTML({ target: 'wechat', onProgress: onProgress });
  }

  /**
   * 等图片加载完再量尺寸。
   * 没加载完时 naturalWidth 是 0，会漏掉「宽图要写死 100%」的判断，
   * 于是同一个文档两次复制可能得到不同结果。最多等 3 秒，不阻塞太久。
   */
  function waitImages(root, timeout) {
    const pending = $$('img', root).filter((im) => !(im.complete && im.naturalWidth));
    if (!pending.length) return Promise.resolve();
    const waits = pending.map((im) => new Promise((res) => {
      im.addEventListener('load', res, { once: true });
      im.addEventListener('error', res, { once: true });
    }));
    return Promise.race([
      Promise.all(waits),
      new Promise((res) => setTimeout(res, timeout || 3000))
    ]);
  }

  /** 取文章标题：首个一级标题 → 首个标题 → 首行文字 */
  function extractArticleTitle() {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const h1 = $('h1', el.preview);
    if (h1) {
      const text = clean(h1.textContent);
      if (text) return { text: text, fromH1: true };
    }
    const anyHeading = $('h1, h2, h3', el.preview);
    if (anyHeading) {
      const text = clean(anyHeading.textContent);
      if (text) return { text: text, fromH1: false };
    }
    const firstLine = (el.editor.value || '').split('\n').map((s) => s.trim()).filter(Boolean)[0] || '';
    return { text: clean(firstLine.replace(/^#+\s*/, '')).slice(0, 80) || '未命名文章', fromH1: false };
  }

  /**
   * 知乎公式节点（对齐 zimya/zhihu_obsidian 的 src/math.ts）：
   *
   *   equation（默认，推荐）：
   *     行内公式：<img eeimg="1" src="//www.zhihu.com/equation?tex=..." alt="...">
   *     块级公式：<p><img eeimg="2" src="//www.zhihu.com/equation?tex=..." alt="..."></p>
   *     关键细节：
   *       1. 块级必须用 eeimg="2" 且外层包 <p>，行内用 eeimg="1"；
   *       2. src 必须使用协议相对地址 //www.zhihu.com/equation?tex=...（去掉 https:）；
   *       3. alt 中的换行符替换为空格，且不附加多余的 class 或内联 style，
   *          知乎 Draft.js 编辑器粘贴或导入草稿箱时会将其识别为原生可编辑公式节点。
   *   png：走 MathJax SVG 栅格化 + 上传知乎图床（picx.zhimg.com）。
   *   latex：退成 $…$ 源码。
   */
  function makeZhihuMath(tex, display, mode, parentTag) {
    const cleanTex = String(tex || '').trim();
    if (mode === 'latex') {
      const span = document.createElement('span');
      span.textContent = display ? '$$' + cleanTex + '$$' : '$' + cleanTex + '$';
      return span;
    }
    const encodedTex = encodeURIComponent(cleanTex);
    const altTex = cleanTex.replace(/[\n\r]+/g, ' ');
    const img = document.createElement('img');
    img.setAttribute('eeimg', display ? '2' : '1');
    img.setAttribute('src', '//www.zhihu.com/equation?tex=' + encodedTex);
    img.setAttribute('alt', altTex);
    img.setAttribute('data-eq-img', '1');
    if (display && parentTag !== 'p') {
      const p = document.createElement('p');
      p.appendChild(img);
      return p;
    }
    return img;
  }

  /* ================================================================
   * 10.2 知乎含公式表格转 LaTeX \begin{array} 公式块
   *      （完整移植自 zimya/zhihu_obsidian 的 src/math_table.ts & math_table_validation.ts）
   * ================================================================ */

  const ZHIHU_MT_TEXT_WIDTH = 28;
  const ZHIHU_MT_MAX_CHUNK_ROWS = 30;
  const ZHIHU_MT_MAX_URL_LEN = 7500;
  const ZHIHU_MT_BASE_URL = 'https://www.zhihu.com/equation?tex=';
  const zhihuEqValidCache = new Map();

  function zhihuCharWidth(ch) {
    return ch.charCodeAt(0) <= 0x7f ? 1 : 2;
  }

  function escapeLatexOutsideText(str) {
    let out = '';
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === '\\') out += '\\textbackslash ';
      else if (ch === '{') out += '\\{';
      else if (ch === '}') out += '\\}';
      else if (ch === '$') out += '\\$';
      else if (ch === '&') out += '\\&';
      else if (ch === '#') out += '\\#';
      else if (ch === '%') out += '\\%';
      else if (ch === '_') out += '\\_';
      else if (ch === '^') out += '\\textasciicircum ';
      else if (ch === '~') out += '\\textasciitilde ';
      else out += ch;
    }
    return out;
  }

  function extractCellSegments(cellEl) {
    const segs = [];
    const walk = (node) => {
      if (node.nodeType === 3) {
        if (node.nodeValue) segs.push({ type: 'text', content: node.nodeValue });
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();
      if (node.classList && node.classList.contains('wx-math')) {
        const tex = (node.getAttribute('data-tex') || '').replace(/\r?\n/g, ' ').trim();
        if (tex) segs.push({ type: 'math', content: tex });
        return;
      }
      if (tag === 'strong' || tag === 'b') {
        if (node.querySelector('.wx-math')) {
          Array.from(node.childNodes).forEach(walk);
        } else {
          segs.push({ type: 'bold', content: node.textContent || '' });
        }
        return;
      }
      if (tag === 'em' || tag === 'i') {
        if (node.querySelector('.wx-math')) {
          Array.from(node.childNodes).forEach(walk);
        } else {
          segs.push({ type: 'italic', content: node.textContent || '' });
        }
        return;
      }
      if (tag === 'code') {
        segs.push({ type: 'code', content: node.textContent || '' });
        return;
      }
      if (tag === 'br') {
        segs.push({ type: 'text', content: ' ' });
        return;
      }
      Array.from(node.childNodes).forEach(walk);
    };
    Array.from(cellEl.childNodes).forEach(walk);
    return segs;
  }

  function cellSegmentsToLatex(segs, isHeader) {
    if (!segs.length) return '\\text{}';
    const hasOnlyMath = segs.every((s) => s.type === 'math' || (s.type === 'text' && !s.content.trim()));
    if (hasOnlyMath) {
      const mathParts = segs.filter((s) => s.type === 'math').map((s) => '{' + s.content + '\n}');
      return mathParts.join(' ');
    }

    const lines = [];
    let currentLine = [];
    let currentWidth = 0;

    const flushLine = () => {
      if (currentLine.length > 0) {
        lines.push(currentLine.join(''));
        currentLine = [];
        currentWidth = 0;
      }
    };

    const wrapCmd = (type, escaped) => {
      // 表头里的纯文本直接用 \textbf{...}，切勿在末尾把含公式/嵌套 \text{} 的整串包进 \textbf{}
      // （MathJax 会把 \textbf{} 内部当纯文本，导致 \text{}、{m} 原样打印出来）
      if (type === 'bold' || (isHeader && type === 'text')) return '\\textbf{' + escaped + '}';
      if (type === 'italic') return '\\textit{' + escaped + '}';
      if (type === 'code') return '\\texttt{' + escaped + '}';
      return '\\text{' + escaped + '}';
    };

    for (const seg of segs) {
      if (seg.type === 'math') {
        const mw = Math.max(4, Math.min(seg.content.length, 12));
        if (currentWidth + mw > ZHIHU_MT_TEXT_WIDTH && currentLine.length > 0) {
          flushLine();
        }
        currentLine.push('{' + seg.content + '\n}');
        currentWidth += mw;
      } else {
        let buf = '';
        for (const ch of seg.content) {
          if (ch === '\n' || ch === '\r') continue;
          const cw = zhihuCharWidth(ch);
          if (currentWidth + cw > ZHIHU_MT_TEXT_WIDTH && (currentLine.length > 0 || buf.length > 0)) {
            if (buf.length > 0) {
              currentLine.push(wrapCmd(seg.type, escapeLatexOutsideText(buf)));
              buf = '';
            }
            flushLine();
          }
          buf += ch;
          currentWidth += cw;
        }
        if (buf.length > 0) {
          currentLine.push(wrapCmd(seg.type, escapeLatexOutsideText(buf)));
        }
      }
    }
    flushLine();

    if (lines.length === 0) {
      return '\\text{}';
    }
    if (lines.length === 1) {
      return lines[0];
    }
    return '\\begin{array}{c} ' + lines.join(' \\\\ ') + ' \\end{array}';
  }

  function buildZhihuLatexArrayChunk(colSpec, headerRowLatex, dataRowsLatex) {
    const lines = [];
    lines.push('\\small');
    lines.push('\\begin{array}{' + colSpec + '}');
    lines.push('\\hline');
    lines.push(headerRowLatex);
    lines.push('\\hline');
    for (const row of dataRowsLatex) {
      lines.push(row);
    }
    lines.push('\\hline');
    lines.push('\\end{array}');
    return lines.join('\n');
  }

  function domTableToLatexChunks(tableEl) {
    // 含链接、图片、脚注、删除线等知乎公式无法表达的单元格内容时，回退为知乎原生表格
    if (tableEl.querySelector('a, img, sup, s, del')) return null;
    const trs = $$('tr', tableEl);
    if (!trs.length) return null;

    const firstCells = $$('th, td', trs[0]);
    const colCount = firstCells.length;
    if (!colCount) return null;

    const colAligns = firstCells.map((cell) => {
      const align = (cell.style && cell.style.textAlign) || cell.getAttribute('align') || '';
      if (/center/i.test(align)) return 'c';
      if (/right/i.test(align)) return 'r';
      return 'l';
    });
    const colSpec = '|' + colAligns.join('|') + '|';

    const formatRow = (tr, isHeader) => {
      const cells = $$('th, td', tr);
      const out = [];
      for (let c = 0; c < colCount; c++) {
        const cell = cells[c];
        if (!cell) {
          out.push('\\text{}');
        } else {
          out.push(cellSegmentsToLatex(extractCellSegments(cell), isHeader));
        }
      }
      return out.join(' & ') + ' \\\\';
    };

    const headerRowLatex = formatRow(trs[0], true);
    const dataRowsLatex = trs.slice(1).map((tr) => formatRow(tr, false));

    if (!dataRowsLatex.length) {
      const single = buildZhihuLatexArrayChunk(colSpec, headerRowLatex, []);
      if (ZHIHU_MT_BASE_URL.length + encodeURIComponent(single).length > ZHIHU_MT_MAX_URL_LEN) return null;
      return [single];
    }

    const chunks = [];
    let currentRows = [];

    for (const row of dataRowsLatex) {
      const candidateRows = currentRows.concat([row]);
      const candidateLatex = buildZhihuLatexArrayChunk(colSpec, headerRowLatex, candidateRows);
      const candidateLen = ZHIHU_MT_BASE_URL.length + encodeURIComponent(candidateLatex).length;
      const exceedsRows = candidateRows.length > ZHIHU_MT_MAX_CHUNK_ROWS;
      const exceedsUrl = candidateLen > ZHIHU_MT_MAX_URL_LEN;

      if ((exceedsRows || exceedsUrl) && currentRows.length > 0) {
        chunks.push(buildZhihuLatexArrayChunk(colSpec, headerRowLatex, currentRows));
        currentRows = [row];
        const singleRowLatex = buildZhihuLatexArrayChunk(colSpec, headerRowLatex, currentRows);
        if (ZHIHU_MT_BASE_URL.length + encodeURIComponent(singleRowLatex).length > ZHIHU_MT_MAX_URL_LEN) {
          return null;
        }
      } else {
        if (exceedsUrl) return null;
        currentRows = candidateRows;
      }
    }

    if (currentRows.length > 0) {
      chunks.push(buildZhihuLatexArrayChunk(colSpec, headerRowLatex, currentRows));
    }
    return chunks;
  }

  async function validateZhihuLatexChunks(chunks) {
    if (!state.serverOk) return true;
    for (const chunk of chunks) {
      if (zhihuEqValidCache.has(chunk)) {
        if (!zhihuEqValidCache.get(chunk)) return false;
        continue;
      }
      try {
        const res = await fetch('/api/zhihu/validate-equation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tex: chunk })
        });
        const data = await res.json();
        const valid = Boolean(res.ok && data && data.valid);
        zhihuEqValidCache.set(chunk, valid);
        if (!valid) return false;
      } catch (e) {
        // 网络离线或超时不强制阻断本地构建
        return true;
      }
    }
    return true;
  }

  async function convertZhihuMathTables(root, report) {
    const tables = $$('table', root).filter((t) => Boolean(t.querySelector('.wx-math')));
    if (!tables.length) return;
    for (let i = 0; i < tables.length; i++) {
      const table = tables[i];
      if (report) report({ phase: 'table', done: i, total: tables.length });
      const chunks = domTableToLatexChunks(table);
      if (!chunks || !chunks.length) continue;
      const valid = await validateZhihuLatexChunks(chunks);
      if (!valid) continue;

      const frag = document.createDocumentFragment();
      for (const latex of chunks) {
        frag.appendChild(makeZhihuMath(latex, true, 'equation', 'article'));
      }
      table.parentNode.replaceChild(frag, table);
    }
  }

  /**
   * 知乎图片处理（对齐 zimya/zhihu_obsidian 的 src/image_service.ts & src/custom_render.ts）：
   *
   * 1. 图注展开：将预览里的 <figure class="wx-figure"><img ...><figcaption>...</figcaption></figure>
   *    还原为知乎原生的 img[data-caption="..."]，避免残留图注文字段落；
   * 2. 直传知乎 OSS 图床（MD5 预检 + zhihu-pics-upload.zhimg.com PUT + 轮询），
   *    写入知乎原生 Draft.js 图片属性：
   *    data-caption / data-size="normal" / data-rawwidth / data-rawheight /
   *    data-watermark / data-original-src / data-watermark-src / data-private-watermark-src。
   */
  function zhihuImagePlaceholder(name, caption) {
    const span = document.createElement('span');
    span.setAttribute('style',
      'display:block;color:#98a2b3;background:#f7f8fa;border:1px dashed #d0d5dd;' +
      'border-radius:4px;padding:10px;text-align:center;font-size:13px;margin:0.8em 0');
    // 图片没传上去时，图注文字还得跟着走，否则公式就彻底看不见了
    span.textContent = '［图片未能上传：' + name + '，请在此处手动插入］' + (caption ? ' 图注：' + caption : '');
    return span;
  }

  function applyZhihuImgAttrs(img, meta, caption) {
    const natW = meta.width || Number(img.getAttribute('data-natw')) || img.naturalWidth || 0;
    const natH = meta.height || img.naturalHeight || 0;
    img.setAttribute('src', meta.url);
    img.setAttribute('data-caption', caption || '');
    img.setAttribute('data-size', 'normal');
    img.setAttribute('data-rawwidth', String(natW));
    img.setAttribute('data-rawheight', String(natH));
    img.setAttribute('data-watermark', meta.watermark || 'normal');
    img.setAttribute('data-original-src', meta.original_src || meta.url);
    img.setAttribute('data-watermark-src', meta.watermark_src || meta.url);
    img.setAttribute('data-private-watermark-src', '');
    img.removeAttribute('alt');
    img.removeAttribute('title');
  }

  /**
   * 知乎图注：把图注里的 LaTeX 转成知乎原生公式节点（<img eeimg="1">）。
   * 知乎的 img[data-caption] 是纯文本字段，渲染不了公式；之前整段塞进去，
   * 用户看到的就是 $\sigma = \kappa$ 这样的源码。
   *
   * 知乎规定图注只能绑在「独占一段的图片」上，所以策略是：
   * - 建一个隐藏段落，把图注拆成「文字 + 公式 img」，整体移出正文；
   * - 复制时把它的 HTML 同时写进剪贴板（text/html），
   *   正文里再放一句可点击的「查看图注」引用提示。
   * 粘进知乎后，用户 Ctrl+A → Ctrl+C → Ctrl+V 一次，这个段落就会就位。
   */
  function buildZhihuCaptionBlock(img, caption) {
    const segs = [];
    // 行内 $…$ 与行间 $$…$$ 都认；公式后面的中文标点原样保留
    const re = /(\$\$?)([^$]+?)\1/g;
    let last = 0;
    let m;
    while ((m = re.exec(caption)) !== null) {
      if (m.index > last) segs.push({ type: 'text', value: caption.slice(last, m.index) });
      segs.push({ type: 'math', value: m[2].trim() });
      last = re.lastIndex;
    }
    if (last < caption.length) segs.push({ type: 'text', value: caption.slice(last) });
    if (!segs.some((s) => s.type === 'math')) return null;

    const imgW = Number(img.getAttribute('data-rawwidth')) || 0;
    const imgH = Number(img.getAttribute('data-rawheight')) || 0;
    if (!imgW) return null;

    const wrapper = document.createElement('div');
    // 标记只能出现在标记里，别写成属性名 —— cleanAttributes 会把任何 data-* 属性删掉，
    // 一旦被删，buildArticleHTML 就找不到这些块，它们会跟着正文混进公众号/预览输出。
    wrapper.setAttribute('data-zhihu-caption-block', '1');
    wrapper.setAttribute('data-zhihu-caption-for', caption.slice(0, 40));

    const cap = document.createElement('p');
    // makeZhihuMath(tex, display, mode, parentTag)：mode 必须显式给 equation，
    // 否则默认落到 latex 分支，图注里又会变成 $…$ 源码。
    const mathMode = state.settings.zhihuMathMode || 'equation';
    for (const s of segs) {
      if (s.type === 'math') {
        cap.appendChild(makeZhihuMath(s.value, false, mathMode, 'p'));
      } else {
        cap.appendChild(document.createTextNode(s.value));
      }
    }
    wrapper.appendChild(cap);
    // 隐藏定位：不能 display:none（contenteditable 里隐藏内容复制时会被浏览器丢掉），
    // 也不能用 left:-99999px 这种会写进导出的值；用 clip 裁掉即可。
    wrapper.setAttribute('style', 'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;');
    return wrapper;
  }

  async function prepareZhihuImages(wrapper, report, failures) {
    // 先把 figure.wx-figure 展开，把 figcaption 写入 img 的 data-caption
    $$('figure.wx-figure', wrapper).forEach((fig) => {
      const img = fig.querySelector('img');
      const cap = fig.querySelector('figcaption');
      if (img) {
        const capText = (cap ? (cap.getAttribute('data-raw-caption') || cap.textContent) : '') || img.getAttribute('title') || img.getAttribute('alt') || '';
        img.setAttribute('data-caption', capText.trim());
        const p = document.createElement('p');
        p.appendChild(img);
        fig.replaceWith(p);
      }
    });

    const imgs = $$('img', wrapper);
    const total = imgs.length;
    const cache = new Map();       // 原地址 → meta 对象
    let done = 0;
    let warned = false;
    let stopUpload = false;        // 凭据失效后不再重试，剩下的直接占位

    for (const img of imgs) {
      const raw = img.getAttribute('src') || '';
      if (!raw) continue;
      // equation 模式的公式图指向 //www.zhihu.com/equation，属于原生公式节点，跳过图片上传
      if (img.hasAttribute('data-eq-img') || img.hasAttribute('eeimg')) { done++; continue; }

      report({ phase: 'image', done: done, total: total });

      const caption = (img.getAttribute('data-caption') || img.getAttribute('title') || img.getAttribute('alt') || '').trim();
      const label = caption.slice(0, 16) || '图片';
      const fileName = nameFromLocalUrl(raw) || raw.split('/').pop() || label;

      const isRemotePublic = /^https?:\/\//i.test(raw) && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(raw);
      const isAlreadyZhimg = /^https?:\/\/[^/]*\.zhimg\.com\//i.test(raw);

      // 1) 已经是知乎图床地址，直接补齐知乎原生属性
      if (isAlreadyZhimg) {
        applyZhihuImgAttrs(img, { url: raw }, caption);
        done++;
        continue;
      }

      // 命中缓存
      if (cache.has(raw)) {
        applyZhihuImgAttrs(img, cache.get(raw), caption);
        done++;
        continue;
      }

      // 外部公网图片：若已配置知乎凭据，则参考 zhihu_obsidian 经后端抓取并转传至知乎 OSS 图床；
      // 若未配置凭据则保留公网原地址并补齐原生属性
      if (isRemotePublic) {
        if (state.zhihuConfigured && !stopUpload) {
          try {
            const meta = await uploadUrlToZhihu(raw);
            cache.set(raw, meta);
            applyZhihuImgAttrs(img, meta, caption);
            done++;
            continue;
          } catch (e) {
            // 外链转存失败时回退保留原公网链接
          }
        }
        applyZhihuImgAttrs(img, { url: raw }, caption);
        done++;
        continue;
      }

      // 2) 凭据已失效：不再发请求
      if (stopUpload) {
        img.replaceWith(zhihuImagePlaceholder(fileName, caption));
        done++;
        continue;
      }

      // 3) 没配置知乎登录凭据
      if (!state.zhihuConfigured) {
        if (!warned) {
          failures.push('未配置「知乎登录凭据」：本机图片无法上传到知乎图床，将用占位符代替');
          warned = true;
        }
        img.replaceWith(zhihuImagePlaceholder(fileName, caption));
        done++;
        continue;
      }

      // 4) 本地图片 / data URI → 直传知乎 OSS 图床
      try {
        let blob;
        let name;
        if (/^data:/i.test(raw)) {
          blob = dataURLtoBlob(raw);
          name = 'img-' + hashString(raw.slice(0, 2000)) + '.png';
        } else {
          const abs = new URL(raw, location.href).href;
          const res = await fetch(abs);
          if (!res.ok) throw new Error('读取本地图片失败 HTTP ' + res.status);
          blob = await res.blob();
          name = fileName;
        }
        const meta = await uploadToZhihu(blob, name);
        cache.set(raw, meta);
        applyZhihuImgAttrs(img, meta, caption);
      } catch (e) {
        failures.push('图片「' + label + '」：' + e.message);
        img.replaceWith(zhihuImagePlaceholder(fileName, caption));
        // Cookie 过期就没必要继续撞了
        if (/Cookie|登录|401|403/i.test(e.message)) stopUpload = true;
      }
      done++;
    }
    report({ phase: 'image', done: done, total: total });

    // 图注里带公式的图片：正文保留引用提示，真正的「图片+公式图注」放到文档末尾，
    // 用户粘贴后在知乎里对末尾那几段 Ctrl+A → Ctrl+C → Ctrl+V 一次即可绑到图片上。
    $$('img[data-caption]', wrapper).forEach((img) => {
      const capText = img.getAttribute('data-caption') || '';
      if (!/\$/.test(capText)) return;
      const block = buildZhihuCaptionBlock(img, capText);
      if (!block) return;
      // 块在复制时要被拼进剪贴板，所以不能挂在藏起来的舞台 #wx-stage 里：
      // 先放进 body 的 <template>（content 里的节点仍然可查可序列化，
      // 又不会被其它代码当成正文扫到），buildArticleHTML 结束时取走并丢弃。
      let stash = document.getElementById('wx-zhihu-caption-stash');
      if (!stash) {
        stash = document.createElement('template');
        stash.id = 'wx-zhihu-caption-stash';
        document.body.appendChild(stash);
      }
      stash.content.appendChild(block);
    });
  }

  /**
   * 知乎专用后处理（完整对齐 zimya/zhihu_obsidian 的 src/custom_render.ts）：
   *  1. 移除文末脚注容器 .wx-footnotes（知乎直接使用行内 <sup data-draft-type="reference">）；
   *  2. 代码块改为 <pre lang="${lang}">${text}</pre>（去掉内层 <code> 与 hljs span）；
   *  3. 原生表格改为 <table data-draft-node="block" data-draft-type="table" data-size="normal"><tbody>...</tbody></table>；
   *  4. h4 / h5 / h6 降级为 <p><strong>...</strong></p>；
   *  5. 链接卡片 [Title](url "card") 与知乎用户提及 [@Name](url "member_mention_hash")；
   *  6. Obsidian Callout 引用块（> [!note] Title / > [!ignore]）转换；
   *  7. 段落内 <br> 拆分为独立 <p>（对应 remarkSplitLinesToParagraphs）。
   */
  function adaptForZhihu(root, keepStyle) {
    // 1) 移除预览/公众号用的文末脚注列表，保留正文里的 <sup data-draft-type="reference">
    $$('.wx-footnotes', root).forEach((fn) => fn.remove());

    // 2) 代码块：<pre lang="python">code</pre>
    $$('pre', root).forEach((pre) => {
      const code = pre.querySelector('code');
      const lang = code ? ((code.className || '').match(/language-([\w+#.-]+)/) || [])[1] : '';
      const text = (code ? code.textContent : pre.textContent) || '';
      pre.removeAttribute('style');
      pre.removeAttribute('class');
      if (lang) pre.setAttribute('lang', lang);
      else pre.removeAttribute('lang');
      pre.textContent = text.replace(/\n$/, '');
    });

    // 3) 原生表格：<table data-draft-node="block" data-draft-type="table" data-size="normal"><tbody>...</tbody></table>
    $$('table', root).forEach((table) => {
      table.setAttribute('data-draft-node', 'block');
      table.setAttribute('data-draft-type', 'table');
      table.setAttribute('data-size', 'normal');
      if (!keepStyle) table.removeAttribute('style');
      const rows = $$('tr', table);
      const tbody = document.createElement('tbody');
      rows.forEach((tr) => {
        if (!keepStyle) tr.removeAttribute('style');
        $$('th, td', tr).forEach((cell) => {
          cell.removeAttribute('align');
          if (!keepStyle) cell.removeAttribute('style');
        });
        tbody.appendChild(tr);
      });
      while (table.firstChild) table.removeChild(table.firstChild);
      table.appendChild(tbody);
    });

    // 4) 四级及以上标题转为 <p><strong>...</strong></p>
    $$('h4, h5, h6', root).forEach((h) => {
      const p = document.createElement('p');
      const strong = document.createElement('strong');
      while (h.firstChild) strong.appendChild(h.firstChild);
      p.appendChild(strong);
      h.replaceWith(p);
    });

    // 5) 链接卡片与 @知乎用户提及
    $$('a', root).forEach((a) => {
      const title = a.getAttribute('title') || '';
      const href = a.getAttribute('href') || '';
      if (title === 'card') {
        const text = (a.textContent || '').trim() || href;
        a.setAttribute('data-draft-node', 'block');
        a.setAttribute('data-draft-type', 'link-card');
        a.setAttribute('data-draft-title', text);
        a.setAttribute('data-draft-cover', '');
        a.removeAttribute('title');
        // 若所在的 <p> 只有这一个链接，把 <p> 展开让 link-card 成为顶层块节点
        const parent = a.parentElement;
        if (parent && parent.tagName.toLowerCase() === 'p') {
          const others = Array.from(parent.childNodes).filter((n) => {
            if (n === a) return false;
            return !(n.nodeType === 3 && !(n.nodeValue || '').trim());
          });
          if (!others.length) parent.replaceWith(a);
        }
      } else if (title.indexOf('member_mention_') === 0) {
        const hash = title.replace('member_mention_', '');
        const peopleHref = href.replace(/^https?:\/\/www\.zhihu\.com/i, '');
        a.setAttribute('class', 'member_mention');
        a.setAttribute('href', peopleHref);
        a.setAttribute('data-hash', hash);
        a.removeAttribute('title');
      }
    });

    // 6) Obsidian 风格 Callout（> [!note] 标题 / > [!ignore]）
    $$('blockquote', root).forEach((bq) => {
      const firstP = bq.querySelector('p');
      if (!firstP) return;
      const firstNode = firstP.firstChild;
      if (!firstNode || firstNode.nodeType !== 3) return;
      const text = firstNode.nodeValue || '';
      const m = text.match(/^\s*\[!([\w-]+)\]([+-])?(?:[ \t]+([^\n]*))?(?:\n|$)/);
      if (!m) return;
      const calloutType = m[1].toLowerCase();
      if (calloutType === 'ignore') {
        const emptyP = document.createElement('p');
        bq.replaceWith(emptyP);
        return;
      }
      const defaultTitle = calloutType.charAt(0).toUpperCase() + calloutType.slice(1);
      const titleText = (m[3] || defaultTitle).trim();
      const rest = text.slice(m[0].length);
      firstNode.nodeValue = rest;

      const titleP = document.createElement('p');
      const strong = document.createElement('strong');
      strong.textContent = titleText;
      titleP.appendChild(strong);

      // 如果原首段去掉首行后还有内容（比如跟在 <br> 后），清掉开头紧邻的 <br>
      while (firstP.firstChild && (
        (firstP.firstChild.nodeType === 3 && !(firstP.firstChild.nodeValue || '').trim()) ||
        (firstP.firstChild.nodeType === 1 && firstP.firstChild.tagName.toLowerCase() === 'br')
      )) {
        const isBr = firstP.firstChild.nodeType === 1 && firstP.firstChild.tagName.toLowerCase() === 'br';
        firstP.removeChild(firstP.firstChild);
        if (isBr) break;
      }

      bq.insertBefore(titleP, firstP);
      if (!firstP.childNodes.length || (!firstP.textContent.trim() && !firstP.querySelector('img, a, sup'))) {
        firstP.remove();
      }
    });

    // 7) 段落内 <br> 拆分为多个独立 <p>（对应 zhihu_obsidian 的 remarkSplitLinesToParagraphs）
    $$('p', root).forEach((p) => {
      const hasDirectBr = Array.from(p.childNodes).some(
        (n) => n.nodeType === 1 && n.tagName.toLowerCase() === 'br'
      );
      if (!hasDirectBr) return;
      const frag = document.createDocumentFragment();
      let curP = document.createElement('p');
      const pStyle = p.getAttribute('style');
      if (pStyle) curP.setAttribute('style', pStyle);

      const flushP = () => {
        // 清理首尾纯换行文本
        if (curP.childNodes.length > 0) {
          frag.appendChild(curP);
        }
        curP = document.createElement('p');
        if (pStyle) curP.setAttribute('style', pStyle);
      };

      Array.from(p.childNodes).forEach((child) => {
        if (child.nodeType === 1 && child.tagName.toLowerCase() === 'br') {
          flushP();
        } else {
          curP.appendChild(child);
        }
      });
      flushP();
      if (frag.childNodes.length > 0) {
        p.replaceWith(frag);
      }
    });

    if (keepStyle) {
      $$('[style]', root).forEach((node) => {
        const st = node.getAttribute('style') || '';
        if (st.indexOf('text-decoration-line') === -1) return;
        node.setAttribute('style', st.replace(/text-decoration-line:\s*([\w ]+)/g, 'text-decoration:$1'));
      });

      $$('s, del', root).forEach((node) => {
        const st = node.getAttribute('style') || '';
        if (st.indexOf('text-decoration') === -1) {
          node.setAttribute('style', (st ? st + ';' : '') + 'text-decoration:line-through');
        }
      });
    }
  }

  /**
   * 移除块级元素之间的孤立换行文本节点（对应 zhihu_obsidian 的 rehypeRemoveBlockNewlines），
   * 避免知乎 Draft.js 把标签间的 "\n" 解析成多余空行；<pre> 和 <code> 内部保持原样。
   */
  function removeZhihuBlockNewlines(root) {
    const walk = (node) => {
      if (!node || !node.childNodes) return;
      if (node.nodeType === 1) {
        const tag = node.tagName.toLowerCase();
        if (tag === 'pre' || tag === 'code') return;
      }
      Array.from(node.childNodes).forEach((child) => {
        if (child.nodeType === 3) {
          if (child.nodeValue === '\n' || child.nodeValue === '\r\n') {
            child.remove();
          }
        } else if (child.nodeType === 1) {
          walk(child);
        }
      });
    };
    walk(root);
  }

  async function copyToClipboard(html, plainText) {
    // 首选：Clipboard API（保留 text/html）
    if (navigator.clipboard && window.ClipboardItem) {
      try {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob([html], { type: 'text/html' }),
            'text/plain': new Blob([plainText], { type: 'text/plain' })
          })
        ]);
        return true;
      } catch (e) { /* 继续降级 */ }
    }
    // 降级：execCommand
    const holder = document.createElement('div');
    holder.contentEditable = 'true';
    holder.style.cssText = 'position:fixed;left:-99999px;top:0;opacity:0;';
    holder.innerHTML = html;
    document.body.appendChild(holder);
    const range = document.createRange();
    range.selectNodeContents(holder);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    sel.removeAllRanges();
    document.body.removeChild(holder);
    return ok;
  }

  async function doCopy() {
    if (state.busy) return;

    // 复制前检查图片是否都能加载，避免粘贴后才发现破图
    const broken = $$('img', el.preview).filter((img) => img.complete && img.naturalWidth === 0);
    if (broken.length) {
      toast('有 ' + broken.length + ' 张图片加载失败，请检查路径是否正确', 'error');
      return;
    }

    // 公众号是让自己的服务器抓取图片的，本机地址它访问不到
    if (!state.wechatConfigured) {
      const localImgs = $$('img', el.preview).filter((img) => {
        const src = img.getAttribute('src') || '';
        return src && !/^(https?:\/\/(?!127\.0\.0\.1|localhost))/i.test(src);
      }).length;
      if (localImgs > 0) {
        const go = confirm(
          '检测到 ' + localImgs + ' 张图片使用本机地址。\n\n' +
          '公众号的图片是微信服务器去抓取的，它访问不到 127.0.0.1，' +
          '粘贴后会显示「系统繁忙」或图片载入失败。\n\n' +
          '建议先点顶栏「公众号配置」填入 AppID / AppSecret。\n\n' +
          '仍要继续复制吗？（图片会显示不出来）'
        );
        if (!go) return;
      }
    }

    state.busy = true;
    state.quotaHit = false;
    const btn = $('#btnCopy');
    const oldText = btn.textContent;
    btn.textContent = '处理中…';
    btn.disabled = true;
    try {
      // 公式多的时候首次复制要逐张上传，提前告知大概会消耗多少次接口调用
      const mathCount = $$('.wx-math', el.preview).length;
      if (state.wechatConfigured && state.settings.wechatDirect && mathCount > 150) {
        const go = confirm(
          '本篇含 ' + mathCount + ' 个公式。\n\n' +
          '首次复制需要为每个公式上传一张图片，约消耗 ' + mathCount + ' 次接口调用；' +
          '公众号的图片接口有每日配额（常见 500 次/天），可能一次就接近用尽。\n\n' +
          '上传过的图片会被缓存，之后再复制同一篇几乎不再消耗配额。\n\n' +
          '仍要继续吗？'
        );
        if (!go) return;
      }

      const result = await buildWechatHTML((p) => {
        btn.textContent = p.phase === 'table'
          ? '表格 ' + Math.min(p.done + 1, p.total) + '/' + p.total
          : '上传 ' + p.done + '/' + p.total;
      });

      // 图片没传成功就不要复制，否则粘过去必然是一堆破图
      if (result.failures && result.failures.length) {
        console.error('图片上传失败：', result.failures);
        if (state.quotaHit) {
          toast(
            '公众号图片接口日配额已用尽（45009），已取消复制。\n' +
            '今天请改用「本机图床 + 导出 HTML」，或等次日 00:00 配额重置后再复制。',
            'error', 8000
          );
        } else {
          toast('图片上传失败，已取消复制：' + result.failures[0], 'error');
        }
        return;
      }

      const ok = await copyToClipboard(result.html, el.preview.innerText);
      if (ok) {
        toast('已复制，去公众号后台粘贴（Ctrl+V）即可');
      } else {
        toast('复制失败，请检查浏览器剪贴板权限', 'error');
      }
    } catch (err) {
      console.error(err);
      toast('复制失败：' + err.message, 'error');
    } finally {
      // 兜底清理：buildWechatHTML 中途抛错时，隐藏舞台可能残留在页面里
      document.querySelectorAll('#wx-stage').forEach((n) => n.remove());
      btn.textContent = oldText;
      btn.disabled = false;
      state.busy = false;
    }
  }

  $('#btnCopy').addEventListener('click', doCopy);

  /* ================================================================
   * 10.5 知乎发布
   * ---------------------------------------------------------------
   * 知乎没有开放的发文接口，所谓「一键发布」的第三方工具都是模拟登录态
   * 调用私有接口，随时可能失效且有账号风险。这里走官方编辑器：
   *   构建知乎格式正文 → 写入剪贴板 → 打开编辑器 → 用户两次 Ctrl+V。
   *
   * 剪贴板同时带两个通道，所以「标题 + 正文」一次就能带走：
   *   text/html  = 排版好的正文
   *   text/plain = 文章标题（知乎标题栏是纯文本输入框，正好读这个通道）
   * ================================================================ */

  const ZHIHU_WRITE_URL = 'https://zhuanlan.zhihu.com/write';

  async function zhihuPublish(mode) {
    if (state.busy) return;
    const act = mode || 'publish';

    // 只复制标题时不必重建全文
    if (act === 'title') {
      const t = state.zhihuTitle || extractArticleTitle().text;
      const ok = await copyToClipboard(escapeHtml(t), t);
      toast(ok ? '标题已复制：' + t : '复制失败，请检查剪贴板权限', ok ? undefined : 'error');
      return;
    }

    // 直接推送草稿箱需要先配置知乎 Cookie
    if (act === 'draft' && !state.zhihuConfigured) {
      toast('请先配置知乎登录凭据（Cookie），再推送到知乎草稿箱', 'error', 4000);
      $('#btnZhihuCfg').click();
      return;
    }

    const btn = $('#btnZhihu');
    const oldText = btn.textContent;
    state.busy = true;
    // 上一次（可能是公众号复制）命中的配额标记不能带进来，
    // 否则这一轮会一张图都不传，直接判失败
    state.quotaHit = false;
    btn.disabled = true;
    btn.textContent = '处理中…';

    try {
      const built = await buildArticleHTML({
        target: 'zhihu',
        onProgress: (p) => {
          if (p.phase === 'table') {
            btn.textContent = '表格 ' + Math.min(p.done + 1, p.total) + '/' + p.total;
          } else if (p.total) {
            btn.textContent = '图片 ' + p.done + '/' + p.total;
          } else {
            btn.textContent = '处理中…';
          }
        }
      });
      state.zhihuTitle = built.title;

      // 图片传不上去时不要静默粘出一堆破图
      if (act !== 'html' && built.failures && built.failures.length) {
        const more = built.failures.length > 3 ? '\n…等 ' + built.failures.length + ' 项' : '';
        const go = confirm(
          '有图片无法在知乎显示：\n\n' +
          built.failures.slice(0, 3).join('\n') + more +
          '\n\n知乎只认公网图片地址，建议先配置「知乎登录凭据（Cookie）」将本机图片直传知乎 OSS 图床。' +
          '这些位置已用「［图片未能上传］」占位符标出，也可以稍后手动拖图进去。\n\n仍要继续吗？'
        );
        if (!go) return;
      }

      if (act === 'html') {
        const doc = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<title>' + escapeHtml(built.title || '知乎文章') + '</title></head>' +
          '<body style="margin:0;padding:20px;background:#fff;">' +
          '<div style="max-width:690px;margin:0 auto;">' + built.html + '</div></body></html>';
        download('知乎-' + new Date().toISOString().slice(0, 10) + '.html', doc, 'text/html;charset=utf-8');
        toast('知乎 HTML 已导出（浏览器打开后可全选复制）');
        return;
      }

      // 直接推送到知乎专栏草稿箱（参考 zimya/zhihu_obsidian 的 publish_service.ts）
      if (act === 'draft') {
        btn.textContent = '推送草稿…';
        const res = await fetch('/api/zhihu/draft', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: built.title || '未命名文章',
            content: built.html
          })
        });
        const data = await res.json().catch(() => ({ ok: false, error: '响应解析失败' }));
        if (!res.ok || !data.ok) {
          throw new Error(data.error || ('创建知乎草稿失败 HTTP ' + res.status));
        }
        const editUrl = data.url || ('https://zhuanlan.zhihu.com/p/' + data.id + '/edit');
        let win = null;
        try { win = window.open(editUrl, '_blank'); } catch (e) { win = null; }
        toast(
          win
            ? '已推送到知乎草稿箱并打开编辑页（ID: ' + data.id + '）'
            : '已推送到知乎草稿箱：' + editUrl,
          undefined,
          5000
        );
        return;
      }

      // publish 时纯文本通道放标题，copy 时放正文纯文本
      const plain = act === 'publish' ? built.title : el.preview.innerText;
      // 剪贴板用 clipboardHtml：比正文多出「图片 + 公式图注」块（知乎图注只能绑在图片上，
      // 详见 buildZhihuCaptionBlock）。
      const clipboardBody = built.clipboardHtml || built.html;
      const ok = await copyToClipboard(clipboardBody, plain);
      if (!ok) {
        toast('复制失败，请检查浏览器剪贴板权限', 'error');
        return;
      }
      if (built.zhihuCaptionBlocks > 0) {
        toast(
          '知乎格式已复制（含 ' + built.zhihuCaptionBlocks + ' 处公式图注）。\n' +
          '粘贴后图注显示为引用提示：在知乎里对末尾那几段 Ctrl+A → Ctrl+C → Ctrl+V 一次，' +
          '图注就会带公式绑到图片上。',
          undefined,
          8000
        );
      }

      if (act === 'copy') {
        toast('知乎格式已复制，到知乎编辑器按 Ctrl+V 粘贴即可');
        return;
      }

      // 剪贴板写入要求当前页面有焦点，所以必须先复制、再开新标签
      let win = null;
      try { win = window.open(ZHIHU_WRITE_URL, '_blank'); } catch (e) { win = null; }
      showZhihuGuide(built.title, built.failures ? built.failures.length : 0);
      if (!win) {
        toast('新标签页被浏览器拦截，请点右下角引导卡里的「打开知乎编辑器」', 'error', 6000);
      }
      if (built.bytes > 24 * 1024 * 1024) {
        toast('正文内嵌图片约 ' + Math.round(built.bytes / 1024 / 1024) +
          'MB，粘贴后需要等知乎逐张上传，请耐心等待', 'error', 7000);
      }
    } catch (err) {
      console.error(err);
      toast('知乎发布失败：' + err.message, 'error');
    } finally {
      // 兜底清理：中途抛错时隐藏舞台可能残留
      document.querySelectorAll('#wx-stage').forEach((n) => n.remove());
      btn.textContent = oldText;
      btn.disabled = false;
      state.busy = false;
    }
  }

  function showZhihuGuide(title, imageWarnings) {
    const box = $('#zhihuGuide');
    if (!box) return;
    $('#zhihuGuideTitle').textContent = title || '未命名文章';

    // 图片没传上去时，引导卡里要说清楚：正文里那些占位符要手动补图
    const warn = $('#zhihuGuideWarn');
    const n = Number(imageWarnings) || 0;
    if (n > 0) {
      warn.textContent = '有 ' + n + ' 处图片未能上传，正文里已用「［图片未能上传］」标出，' +
        '粘贴后需要在知乎里手动插入。';
      warn.classList.add('show');
    } else {
      warn.textContent = '';
      warn.classList.remove('show');
    }

    box.classList.add('show');
  }

  // 顶栏：主按钮直接一键发布，右侧箭头展开更多动作
  $('#btnZhihu').addEventListener('click', () => zhihuPublish('publish'));
  $('#btnZhihuSide').addEventListener('click', () => zhihuPublish('publish'));
  if ($('#btnZhihuDraftSide')) {
    $('#btnZhihuDraftSide').addEventListener('click', () => zhihuPublish('draft'));
  }
  $('#btnZhihuCopySide').addEventListener('click', () => zhihuPublish('copy'));
  $('#btnZhihuTitleSide').addEventListener('click', () => zhihuPublish('title'));

  (function initZhihuMenu() {
    const group = $('#zhihuGroup');
    const more = $('#btnZhihuMore');
    const menu = $('#zhihuMenu');
    if (!group || !more || !menu) return;
    const close = () => {
      menu.classList.remove('open');
      more.setAttribute('aria-expanded', 'false');
    };
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = menu.classList.toggle('open');
      more.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    menu.addEventListener('click', (e) => {
      const item = e.target.closest('button[data-act]');
      if (!item) return;
      close();
      zhihuPublish(item.dataset.act);
    });
    document.addEventListener('click', (e) => {
      if (!group.contains(e.target)) close();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') close();
    });
  })();

  $('#btnZhihuGuideClose').addEventListener('click', () => $('#zhihuGuide').classList.remove('show'));
  $('#btnZhihuGuideTitle').addEventListener('click', () => zhihuPublish('title'));
  $('#btnZhihuGuideRecopy').addEventListener('click', () => zhihuPublish('copy'));


  /* ================================================================
   * 11. 导入 / 导出
   * ================================================================ */

  function download(filename, content, mime) {
    const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  $('#btnImport').addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.md,.markdown,.txt';
    input.onchange = () => {
      const f = input.files && input.files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        el.editor.value = String(reader.result || '');
        render();
        saveDoc();
        toast('已导入 ' + f.name);
      };
      reader.readAsText(f, 'utf-8');
    };
    input.click();
  });

  $('#btnExportMd').addEventListener('click', () => {
    const name = '文章-' + new Date().toISOString().slice(0, 10) + '.md';
    download(name, el.editor.value, 'text/markdown;charset=utf-8');
    toast('Markdown 已导出');
  });

  $('#btnExportHtml').addEventListener('click', async () => {
    try {
      const built = await buildWechatHTML();
      const body = built.html;
      const doc = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>公众号文章</title></head>' +
        '<body style="margin:0;padding:20px;background:#f5f6f8;">' +
        '<div style="max-width:677px;margin:0 auto;background:#fff;padding:24px 20px;border-radius:8px;">' +
        body + '</div></body></html>';
      download('文章-' + new Date().toISOString().slice(0, 10) + '.html', doc, 'text/html;charset=utf-8');
      toast('HTML 已导出（样式已内联）');
    } catch (err) {
      toast('导出失败：' + err.message, 'error');
    }
  });

  /* ================================================================
   * 12. 设置面板
   * ================================================================ */

  function applySettings() {
    const s = state.settings;

    el.preview.setAttribute('data-theme', s.theme);
    el.stage.setAttribute('data-theme', s.theme);
    el.preview.style.setProperty('--wx-font-size', s.fontSize + 'px');
    el.preview.style.setProperty('--wx-line-height', String(s.lineHeight));
    if (s.accent) el.preview.style.setProperty('--wx-accent', s.accent);
    else el.preview.style.removeProperty('--wx-accent');

    document.body.dataset.code = s.codeTheme === 'atom-one-dark' ? 'dark' : 'light';

    const link = $('#hljsTheme');
    const want = s.codeTheme === 'atom-one-dark'
      ? 'vendor/hljs/atom-one-dark.min.css'
      : 'vendor/hljs/github.min.css';
    if (link && !link.href.endsWith(want)) link.href = want;

    // 视图
    document.body.classList.remove('view-editor', 'view-preview');
    if (s.view === 'editor') document.body.classList.add('view-editor');
    if (s.view === 'preview') document.body.classList.add('view-preview');
    $$('#viewTabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.view === s.view));

    // 宽度
    el.stage.style.width = s.width === '100%' ? '100%' : s.width + 'px';
    $$('.preview-tools .chip').forEach((c) => c.classList.toggle('active', c.dataset.width === s.width));

    // 控件回填
    $('#fontSize').value = s.fontSize;
    $('#fontSizeVal').textContent = s.fontSize + 'px';
    $('#lineHeight').value = s.lineHeight;
    $('#lineHeightVal').textContent = Number(s.lineHeight).toFixed(2);
    $('#codeTheme').value = s.codeTheme;
    $('#optMathImage').checked = s.mathImage;
    $('#optImgUpload').checked = s.imgUpload;
    $('#optWechatDirect').checked = s.wechatDirect;
    $('#optTableImage').checked = s.tableImage;
    $('#optBreaks').checked = s.breaks;
    $('#optZhihuStyle').checked = s.zhihuKeepStyle;
    $('#optZhihuTitle').checked = s.zhihuTitleFromH1;
    if ($('#optZhihuMathTable')) $('#optZhihuMathTable').checked = Boolean(s.zhihuMathTable);
    $('#optZhihuTable').checked = s.zhihuTableImage;
    $('#zhihuMathMode').value = s.zhihuMathMode;
    const bedState = $('#zhihuBedState');
    if (bedState) {
      bedState.textContent = state.zhihuConfigured ? '已配置' : '未配置';
      bedState.style.color = state.zhihuConfigured ? 'var(--accent)' : 'var(--muted)';
    }

    $$('#themeGrid .theme-item').forEach((t) => t.classList.toggle('active', t.dataset.theme === s.theme));
    $$('#colorRow .swatch-btn').forEach((c) => c.classList.toggle('active', c.dataset.color === s.accent));

    saveSettings();
  }

  function buildSettingsUI() {
    el.themeGrid.innerHTML = THEMES.map((t) => (
      '<div class="theme-item" data-theme="' + t.id + '">' +
      '<div class="swatch" style="background:' + t.color + '"></div>' +
      '<span>' + t.name + '</span></div>'
    )).join('');

    el.colorRow.innerHTML = ACCENTS.map((c) => {
      if (!c) {
        return '<button class="swatch-btn" data-color="" title="跟随主题" ' +
          'style="background:linear-gradient(135deg,#07c160 0%,#07c160 50%,#e8722a 50%,#e8722a 100%)"></button>';
      }
      return '<button class="swatch-btn" data-color="' + c + '" title="' + c + '" style="background:' + c + '"></button>';
    }).join('');
  }

  el.themeGrid.addEventListener('click', (e) => {
    const item = e.target.closest('.theme-item');
    if (!item) return;
    state.settings.theme = item.dataset.theme;
    applySettings();
    render();
  });

  el.colorRow.addEventListener('click', (e) => {
    const btn = e.target.closest('.swatch-btn');
    if (!btn) return;
    state.settings.accent = btn.dataset.color;
    applySettings();
    render();
  });

  $('#fontSize').addEventListener('input', (e) => {
    state.settings.fontSize = Number(e.target.value);
    applySettings();
  });

  $('#lineHeight').addEventListener('input', (e) => {
    state.settings.lineHeight = Number(e.target.value);
    applySettings();
  });

  $('#codeTheme').addEventListener('change', (e) => {
    state.settings.codeTheme = e.target.value;
    applySettings();
    render();
  });

  $('#optMathImage').addEventListener('change', (e) => {
    state.settings.mathImage = e.target.checked;
    saveSettings();
  });

  $('#optImgUpload').addEventListener('change', (e) => {
    state.settings.imgUpload = e.target.checked;
    saveSettings();
  });

  $('#optWechatDirect').addEventListener('change', (e) => {
    state.settings.wechatDirect = e.target.checked;
    saveSettings();
    if (e.target.checked && !state.wechatConfigured) {
      toast('尚未配置公众号 AppID / AppSecret，将回退为本地图床链接', 'error');
    }
  });

  $('#optTableImage').addEventListener('change', (e) => {
    state.settings.tableImage = e.target.checked;
    saveSettings();
  });

  $('#optBreaks').addEventListener('change', (e) => {
    state.settings.breaks = e.target.checked;
    md.set({ breaks: e.target.checked });
    saveSettings();
    render();
  });

  $('#optZhihuStyle').addEventListener('change', (e) => {
    state.settings.zhihuKeepStyle = e.target.checked;
    saveSettings();
  });

  $('#optZhihuTitle').addEventListener('change', (e) => {
    state.settings.zhihuTitleFromH1 = e.target.checked;
    saveSettings();
  });

  if ($('#optZhihuMathTable')) {
    $('#optZhihuMathTable').addEventListener('change', (e) => {
      state.settings.zhihuMathTable = e.target.checked;
      saveSettings();
    });
  }

  $('#optZhihuTable').addEventListener('change', (e) => {
    state.settings.zhihuTableImage = e.target.checked;
    saveSettings();
  });

  $('#zhihuMathMode').addEventListener('change', (e) => {
    state.settings.zhihuMathMode = e.target.value;
    saveSettings();
  });

  /* ---------- 知乎登录凭据（图片直传知乎图床） ---------- */

  /** 1×1 透明 PNG，用来验证知乎凭据是否可用（不占任何配额） */
  const ZHIHU_TEST_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ' +
    'AAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  const zhihuModal = $('#zhihuModal');

  $('#btnZhihuCfg').addEventListener('click', async () => {
    $('#zhihuTestResult').className = 'wx-test-result';
    $('#zhihuTestResult').textContent = '';
    $('#zhihuCookie').value = '';
    zhihuModal.classList.add('show');
    // 已保存过凭据时回填输入框：否则「自动获取」成功后再点保存，会因为输入框为空
    // 而误报「请粘贴完整 Cookie（必须包含 z_c0=）」
    try {
      const res = await fetch('/api/zhihu/config', { cache: 'no-store' });
      const data = await res.json();
      if (data && data.ok && data.cookie) {
        $('#zhihuCookie').value = data.cookie;
        $('#zhihuTestResult').className = 'wx-test-result show ok';
        $('#zhihuTestResult').textContent =
          '已保存知乎凭据（' + data.cookie.length + ' 字符，含 z_c0），可修改后重新保存。';
      }
    } catch (e) { /* 服务未启动时忽略，保持空输入 */ }
  });
  $('#btnCloseZhihuModal').addEventListener('click', () => zhihuModal.classList.remove('show'));
  $('#btnCancelZhihuCfg').addEventListener('click', () => zhihuModal.classList.remove('show'));
  zhihuModal.addEventListener('click', (e) => { if (e.target === zhihuModal) zhihuModal.classList.remove('show'); });

  if ($('#btnZhihuAutoLogin')) {
    $('#btnZhihuAutoLogin').addEventListener('click', async () => {
      const btn = $('#btnZhihuAutoLogin');
      const box = $('#zhihuTestResult');
      btn.disabled = true;
      box.className = 'wx-test-result show wait';
      box.textContent = '正在打开知乎登录窗口，请在弹出的窗口中扫码或登录…';
      try {
        const res = await fetch('/api/zhihu/login-browser', { method: 'POST' });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || ('登录失败 HTTP ' + res.status));
        // 服务端已经把 Cookie 存进 config.json 了；顺手回填输入框，
        // 这样用户这时再点「保存」也不会因为输入框是空的而报错
        if (data.cookie) $('#zhihuCookie').value = data.cookie;
        state.zhihuConfigured = Boolean(data.configured);
        applySettings();

        box.className = 'wx-test-result show wait';
        box.textContent = '已自动获取凭据，正在验证（上传 1×1 测试图）…';
        try {
          const meta = await uploadToZhihu(dataURLtoBlob(ZHIHU_TEST_PNG), 'zhihu-test.png');
          box.className = 'wx-test-result show ok';
          box.textContent = '自动获取并验证通过！图片会传到知乎图床：' + meta.url;
          toast('知乎登录凭据已自动获取并验证通过');
          setTimeout(() => zhihuModal.classList.remove('show'), 1600);
        } catch (e) {
          box.className = 'wx-test-result show err';
          box.textContent = '已获取凭据，但测试上传失败：' + e.message;
        }
      } catch (err) {
        box.className = 'wx-test-result show err';
        box.textContent = '自动获取失败：' + err.message;
      } finally {
        btn.disabled = false;
      }
    });
  }

  $('#btnSaveZhihuCfg').addEventListener('click', async () => {
    const box = $('#zhihuTestResult');
    const cookie = $('#zhihuCookie').value.trim();
    if (!cookie) {
      // 已配置过（多半是「知乎登录并自动获取」存进去的）时不该报「请粘贴 Cookie」：
      // 那份凭据本来就已经生效，只是输入框被清空了。
      if (state.zhihuConfigured) {
        box.className = 'wx-test-result show ok';
        box.textContent = '当前知乎凭据已经保存并生效，无需重复保存；要更换请粘贴新 Cookie 或点「知乎登录并自动获取」。';
        return;
      }
      box.className = 'wx-test-result show err';
      box.textContent = '请粘贴完整 Cookie（必须包含 z_c0=）';
      return;
    }
    box.className = 'wx-test-result show wait';
    box.textContent = '正在保存…';
    try {
      const res = await fetch('/api/zhihu/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookie: cookie })
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '保存失败');
      state.zhihuConfigured = Boolean(data.configured);
      applySettings();
      if (!state.zhihuConfigured) {
        box.className = 'wx-test-result show ok';
        box.textContent = '凭据已清空，知乎发布时本机图片会用占位符代替。';
        return;
      }

      // 保存后立刻用一张 1×1 的图验证一次：凭据不对现在就知道，
      // 不用等发一篇长文才发现图片全失败
      box.className = 'wx-test-result show wait';
      box.textContent = '已保存，正在验证（通过知乎 OSS 图床管线上传一张 1×1 测试图）…';
      try {
        const meta = await uploadToZhihu(dataURLtoBlob(ZHIHU_TEST_PNG), 'zhihu-test.png');
        box.className = 'wx-test-result show ok';
        box.textContent = '验证通过，图片会传到知乎图床：' + meta.url;
        toast('知乎凭据验证通过，图片可直传知乎 OSS 图床');
        setTimeout(() => zhihuModal.classList.remove('show'), 1600);
      } catch (e) {
        box.className = 'wx-test-result show err';
        box.textContent = '凭据已保存，但测试上传失败：' + e.message;
      }
    } catch (err) {
      box.className = 'wx-test-result show err';
      box.textContent = '保存失败：' + err.message;
    }
  });

  $('#viewTabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    state.settings.view = tab.dataset.view;
    applySettings();
  });

  $$('.preview-tools .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.settings.width = chip.dataset.width;
      applySettings();
    });
  });

  $$('.side-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      $$('.side-tab').forEach((t) => t.classList.toggle('active', t === tab));
      $$('.side-page').forEach((p) => p.classList.toggle('active', p.dataset.page === tab.dataset.tab));
      if (tab.dataset.tab === 'images') refreshImages();
    });
  });

  /* ================================================================
   * 13. 公众号素材库配置
   * ================================================================ */

  const modal = $('#wechatModal');
  $('#btnWechatCfg').addEventListener('click', async () => {
    $('#wxTestResult').className = 'wx-test-result';
    $('#wxTestResult').textContent = '';
    $('#wxAppSecret').value = '';
    modal.classList.add('show');
    try {
      const res = await fetch('/api/wechat/status');
      const data = await res.json();
      // 回填完整 AppID（不是打码值，否则再次保存会写入假值）
      $('#wxAppId').value = data.appId || '';
      state.wechatHasSecret = Boolean(data.hasSecret);
      $('#wxAppSecret').placeholder = data.hasSecret ? '已保存，留空则不修改' : 'AppSecret（32 位）';
    } catch (e) { /* ignore */ }
  });
  $('#btnCloseModal').addEventListener('click', () => modal.classList.remove('show'));
  $('#btnCancelCfg').addEventListener('click', () => modal.classList.remove('show'));
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('show'); });

  $('#btnSaveCfg').addEventListener('click', async () => {
    const appId = $('#wxAppId').value.trim();
    const appSecret = $('#wxAppSecret').value.trim();
    const box = $('#wxTestResult');

    // 公众号后台会把 AppID/Secret 打码显示（形如 wx41c1****），复制到打码值是最常见的错误
    if (!appId) {
      box.className = 'wx-test-result show err';
      box.textContent = '请填写 AppID';
      return;
    }
    if (appId.indexOf('*') !== -1 || appSecret.indexOf('*') !== -1) {
      box.className = 'wx-test-result show err';
      box.textContent = '检测到 * 号：这是公众号后台打码后的显示值，请点击「显示/重置」拿到完整密钥再复制。';
      return;
    }
    if (!/^wx[0-9a-f]{16}$/i.test(appId)) {
      box.className = 'wx-test-result show err';
      box.textContent = 'AppID 格式不对：应为 wx 开头共 18 位（当前 ' + appId.length + ' 位）。';
      return;
    }
    if (appSecret && appSecret.length !== 32) {
      box.className = 'wx-test-result show err';
      box.textContent = 'AppSecret 格式不对：应为 32 位（当前 ' + appSecret.length + ' 位）。';
      return;
    }
    if (!appSecret && !state.wechatHasSecret) {
      box.className = 'wx-test-result show err';
      box.textContent = '请填写 AppSecret';
      return;
    }

    try {
      const res = await fetch('/api/wechat/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId, appSecret })
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '保存失败');
      state.wechatConfigured = Boolean(data.configured);
      if (!state.wechatConfigured) {
        modal.classList.remove('show');
        toast('配置已清空');
        return;
      }
      state.settings.wechatDirect = true;
      saveSettings();
      applySettings();

      // 保存后立即验证，避免带着错误凭据去复制
      box.className = 'wx-test-result show wait';
      box.textContent = '配置已保存，正在验证…';
      const t = await (await fetch('/api/wechat/test')).json();
      if (t.ok) {
        box.className = 'wx-test-result show ok';
        box.textContent = '验证通过，素材库现有图片 ' + (t.imageCount || 0) + ' 张。可以复制文章了。';
        toast('公众号配置已验证，已启用直链上传');
        setTimeout(() => modal.classList.remove('show'), 1200);
      } else {
        box.className = 'wx-test-result show err';
        box.textContent = '已保存，但验证失败：' + t.error;
      }
    } catch (err) {
      box.className = 'wx-test-result show err';
      box.textContent = '保存失败：' + err.message;
    }
  });

  $('#btnTestCfg').addEventListener('click', async () => {
    const box = $('#wxTestResult');
    box.className = 'wx-test-result show wait';
    box.textContent = '正在测试…';
    try {
      const res = await fetch('/api/wechat/test');
      const data = await res.json();
      if (data.ok) {
        box.className = 'wx-test-result show ok';
        box.textContent = '连接正常。素材库现有图片 ' + (data.imageCount || 0) + ' 张，可以正常上传。';
      } else {
        box.className = 'wx-test-result show err';
        box.textContent = '失败：' + data.error;
      }
    } catch (err) {
      box.className = 'wx-test-result show err';
      box.textContent = '请求失败：' + err.message;
    }
  });

  if ($('#btnQueryIp')) {
    $('#btnQueryIp').addEventListener('click', async () => {
      const btn = $('#btnQueryIp');
      const box = $('#wxTestResult');
      btn.disabled = true;
      box.className = 'wx-test-result show wait';
      box.textContent = '正在查询本机公网出口 IP…';
      try {
        const res = await fetch('/api/public-ip');
        const data = await res.json();
        if (!res.ok || !data.ok || !data.ip) throw new Error(data.error || '查询失败');
        let copied = false;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(data.ip);
            copied = true;
          }
        } catch (e) { /* ignore clipboard failure */ }
        box.className = 'wx-test-result show ok';
        box.textContent = '本机公网出口 IP：' + data.ip + (copied ? '（已自动复制到剪贴板，可直接粘贴到公众号白名单）' : '（请复制上方 IP 加入公众号白名单）');
        toast('本机公网 IP：' + data.ip + (copied ? '（已复制）' : ''));
      } catch (err) {
        box.className = 'wx-test-result show err';
        box.textContent = '查询失败：' + err.message;
      } finally {
        btn.disabled = false;
      }
    });
  }

  /* ================================================================
   * 14. 分栏拖动
   * ================================================================ */

  (function initSplitter() {
    const splitter = $('#splitter');
    const paneEditor = $('#paneEditor');
    const workspace = $('#workspace');
    let dragging = false;

    splitter.addEventListener('mousedown', (e) => {
      dragging = true;
      splitter.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const rect = workspace.getBoundingClientRect();
      const sideWidth = 292;
      const available = rect.width - sideWidth - 5;
      let w = e.clientX - rect.left;
      w = Math.max(240, Math.min(available - 240, w));
      paneEditor.style.flex = '0 0 ' + w + 'px';
    });

    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      splitter.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    });
  })();

  /* ================================================================
   * 15. 启动
   * ================================================================ */

  async function boot() {
    loadSettings();

    // 支持通过 ?view=split|editor|preview 直接进入指定视图
    const qView = new URLSearchParams(location.search).get('view');
    if (qView && ['split', 'editor', 'preview'].indexOf(qView) !== -1) {
      state.settings.view = qView;
    }

    buildSettingsUI();
    applySettings();
    initMathEditor();

    el.editor.value = await loadInitialDoc();
    render();
    if (state.draftFromLocal) {
      // 浏览器里有旧草稿、磁盘上还没有：马上写一份到 drafts/，之后就以磁盘为准
      flushDraftToDisk();
      toast('已把浏览器里的旧草稿保存到 drafts/current.md');
    } else if (state.draftHasOther) {
      const t = new Date(state.draftSavedAt || Date.now());
      el.saveState.textContent = '已载入磁盘草稿 ' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
      el.saveState.title = '草稿目录：' + (state.draftFile || 'drafts/');
      toast('drafts/ 里还有另一份更新的草稿（来自另一个浏览器窗口）；当前打开的是本浏览器最新的一份。要换用另一份，请直接用那个浏览器打开。', undefined, 8000);
    } else if (state.draftSavedAt) {
      const t = new Date(state.draftSavedAt);
      el.saveState.textContent = '已载入磁盘草稿 ' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
      el.saveState.title = '草稿文件：' + (state.draftFile || 'drafts/current.md');
    }

    await checkServer();
    if (state.serverOk) {
      refreshImages();
      try {
        const res = await fetch('/api/wechat/status');
        const data = await res.json();
        state.wechatConfigured = Boolean(data.configured);
        state.wechatHasSecret = Boolean(data.hasSecret);
        // 服务端已判定配额被打满时，提前告知，避免用户白点一次复制
        // （不置 state.quotaHit：已缓存的图片仍然可以直接命中，不该被拦住）
        if (data.quotaBlocked) {
          setTimeout(() => toast(
            '公众号图片接口配额已用尽（45009），未缓存的图片今天传不上去',
            'error', 8000
          ), 700);
        }
        // AppID 里出现 * 说明存的是后台打码后的值，微信一定拒绝，直接判为无效并提示
        if (state.wechatConfigured && String(data.appId || '').indexOf('*') !== -1) {
          state.wechatConfigured = false;
          state.settings.wechatDirect = false;
          saveSettings();
          applySettings();
          setTimeout(() => toast('公众号配置无效：AppID 含 * 号（像是打码值），请重新填写', 'error'), 600);
        }
        // 首次检测到已配置时自动开启直链上传，之后尊重用户的手动开关
        const autoKey = 'wxeditor:wxauto:v1';
        if (state.wechatConfigured && !localStorage.getItem(autoKey)) {
          state.settings.wechatDirect = true;
          saveSettings();
          applySettings();
          try { localStorage.setItem(autoKey, '1'); } catch (e) { /* ignore */ }
          toast('已启用公众号直链上传，图片将存入微信图床');
        }
      } catch (e) { /* ignore */ }

      // 知乎图床是否已配置（决定本机图片能否直传知乎）
      try {
        const zs = await (await fetch('/api/zhihu/status')).json();
        state.zhihuConfigured = Boolean(zs.configured);
        applySettings();
      } catch (e) { /* ignore */ }
    }

    const ok = await whenMathJax();
    state.mathReady = ok;
    if (ok) {
      // 重新渲染以填充公式
      $$('.wx-math', el.preview).forEach((n) => n.removeAttribute('data-typeset'));
      typesetMath(el.preview);
    } else {
      el.serverBadge.textContent = el.serverBadge.textContent + ' · 公式未加载';
      toast('MathJax 加载失败，公式将以源码显示', 'error');
    }

    window.addEventListener('beforeunload', saveDoc);
    setInterval(saveDoc, 15000);

    if (location.search.indexOf('selftest=1') !== -1) runSelfTest();
  }

  /* ----------------------------------------------------------------
   * 自检：访问 ?selftest=1 时运行，把渲染与复制管线的关键指标写入页面，
   * 便于无头浏览器抓取校验。不影响正常使用。
   * ---------------------------------------------------------------- */
  async function runSelfTest() {
    const out = { ok: true, steps: [] };
    try {
      out.steps.push({ mathNodes: $$('.wx-math', el.preview).length });
      out.steps.push({ mathSvgs: $$('.wx-math svg', el.preview).length });
      const firstSvg = $('.wx-math svg', el.preview);
      out.steps.push({ svgLen: firstSvg ? firstSvg.outerHTML.length : 0 });
      out.steps.push({ svgHasViewBox: firstSvg ? firstSvg.hasAttribute('viewBox') : false });
      out.mathDetail = $$('.wx-math', el.preview).map((n) => {
        const svg = n.querySelector('svg');
        const r = svg ? svg.getBoundingClientRect() : { width: 0, height: 0 };
        return {
          tex: (n.getAttribute('data-tex') || '').slice(0, 18),
          display: n.getAttribute('data-display'),
          rectW: Math.round(r.width),
          rectH: Math.round(r.height),
          attrW: svg ? svg.getAttribute('width') : null,
          attrH: svg ? svg.getAttribute('height') : null,
          vb: svg ? svg.getAttribute('viewBox') : null,
          parentW: n.parentElement ? Math.round(n.parentElement.getBoundingClientRect().width) : 0
        };
      });

      const built = await buildWechatHTML();
      const html = built.html;
      out.failures = built.failures;
      const imgTags = (html.match(/<img[^>]*>/g) || []);
      const blockquote = html.match(/<blockquote[\s\S]{0,400}/);
      const table = html.match(/<table[\s\S]{0,300}/);
      out.steps.push({
        htmlLen: html.length,
        imgCount: imgTags.length,
        inlineStyleCount: (html.match(/style="/g) || []).length,
        mathImgs: imgTags.filter((t) => /height:\s*\d+px/.test(t)).length,
        hasClassAttr: /\sclass="/.test(html),
        hasDiv: /<div/.test(html),
        hasSection: /<section/.test(html),
        hasFigureTag: /<figure/.test(html),
        hasFigcaptionTag: /<figcaption/.test(html),
        tableTags: (html.match(/<table/g) || []).length,
        relativeImgs: imgTags.filter((t) => /src="(?!https?:|data:)/.test(t)).length,
        imgTags: imgTags.slice(0, 3),
        blockquote: blockquote ? blockquote[0] : '',
        table: table ? table[0] : '',
        sample: html.slice(0, 400)
      });
      out.__html = html;
      out.previewStats = {
        figures: $$('.wx-figure', el.preview).length,
        figcaption: ($('.wx-figure figcaption', el.preview) || {}).textContent || '',
        tables: $$('table', el.preview).length
      };

      // 知乎管线自检：标题提取、标签降级、公式改写是否都按预期发生
      // 默认关掉知乎图床上传，避免每次自检都往知乎传图；加 &bed=1 可实测
      const zhihuBedBackup = state.zhihuConfigured;
      state.zhihuConfigured = location.search.indexOf('bed=1') !== -1;
      let zhihu;
      try {
        zhihu = await buildArticleHTML({ target: 'zhihu' });
      } finally {
        state.zhihuConfigured = zhihuBedBackup;
      }
      out.zhihu = {
        title: zhihu.title,
        htmlLen: zhihu.html.length,
        hasH1: /<h1/.test(zhihu.html),
        hasFigure: /<figure/.test(zhihu.html),
        hasSection: /<section/.test(zhihu.html),
        hasClassAttr: /\sclass="/.test(zhihu.html),
        eqImgs: (zhihu.html.match(/\/\/www\.zhihu\.com\/equation\?tex=/g) || []).length,
        eeimg1: (zhihu.html.match(/eeimg="1"/g) || []).length,
        eeimg2: (zhihu.html.match(/eeimg="2"/g) || []).length,
        mathTableArrays: (zhihu.html.match(/\\begin\{array\}/g) || []).length,
        dataImgs: (zhihu.html.match(/src="data:/g) || []).length,
        localImgs: (zhihu.html.match(/src="http:\/\/127\.0\.0\.1/g) || []).length,
        placeholders: (zhihu.html.match(/图片未能上传/g) || []).length,
        tableTags: (zhihu.html.match(/<table/g) || []).length,
        draftTables: (zhihu.html.match(/data-draft-type="table"/g) || []).length,
        preLangs: (zhihu.html.match(/<pre\s+lang="[\w+#.-]+"/g) || []).length,
        failures: zhihu.failures,
        sample: zhihu.html.slice(0, 300)
      };
      out.__zhihu = zhihu.html;
      // 图注里带公式的图片：剪贴板通道里额外带上的「图片 + 公式图注」块
      if (zhihu.clipboardHtml) out.zhihuCaptionClip = zhihu.clipboardHtml.length > zhihu.html.length;
      // 表格栅格化诊断：每次转图的单元格数 / 公式图数量 / 加载成功数
      out.tableStats = (window.WxTableShot && window.WxTableShot.statsLog)
        ? window.WxTableShot.statsLog() : null;
      out.ok = out.steps[1].mathSvgs > 0 && out.steps[4].mathImgs > 0 &&
        out.zhihu.eqImgs > 0 && out.zhihu.eeimg1 > 0 && out.zhihu.eeimg2 > 0 &&
        out.zhihu.dataImgs === 0 && out.zhihu.localImgs === 0 &&
        !out.zhihu.hasH1 && !out.zhihu.hasSection;

      // 视图切换回归：切到单栏后，切换控件必须仍然可见可点
      const tabs = $$('#viewTabs .tab');
      const viewTest = [];
      for (const t of tabs) {
        t.click();
        viewTest.push({
          view: t.dataset.view,
          bodyClass: document.body.className.trim(),
          tabsVisible: $('#viewTabs').getBoundingClientRect().width > 0,
          previewWidth: Math.round($('#panePreview').getBoundingClientRect().width),
          editorWidth: Math.round($('#paneEditor').getBoundingClientRect().width)
        });
      }
      tabs[0].click();
      out.viewTest = viewTest;
    } catch (err) {
      out.ok = false;
      out.error = err.message + '\n' + (err.stack || '');
    }
    const fullHtml = out.__html || '';
    delete out.__html;
    const zhihuHtml = out.__zhihu || '';
    delete out.__zhihu;

    const pre = document.createElement('pre');
    pre.id = 'selftest-output';
    pre.textContent = JSON.stringify(out, null, 2);
    document.body.appendChild(pre);

    if (location.search.indexOf('dump=1') !== -1 && fullHtml) {
      const holder = document.createElement('pre');
      holder.id = 'selftest-html';
      holder.textContent = fullHtml;
      document.body.appendChild(holder);

      const holder2 = document.createElement('pre');
      holder2.id = 'selftest-zhihu';
      holder2.textContent = zhihuHtml;
      document.body.appendChild(holder2);
    }
  }

  boot();
})();
