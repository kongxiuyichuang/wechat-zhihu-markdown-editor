/* ============================================================================
 * table-shot.js — 宽表格栅格化（Canvas 2D 直绘）
 *
 * 为什么不用「拼 SVG + <text>」：
 *   1. 单元格里的 LaTeX 公式在复制管线里已经是 <img>，textContent 取不到任何内容，
 *      公式会整片消失，只剩纯文本单元格（表 2.2 / 2.4 的典型症状）；
 *   2. SVG 的 <text> 不换行、不感知字体度量，超出单元格的文字会被相邻单元格的
 *      底色矩形覆盖（表头 "Reaction" 只剩半截）；
 *   3. SVG 里的 <text> 依赖系统字体，中文与数学符号的基线容易漂移。
 *
 * 因此改为：离屏克隆表格 → 读取每个单元格与每个文本片段/图片的真实矩形 →
 * 直接在 canvas 上按「底色 → 网格线 → 内容」三段顺序绘制。
 * 公式图片是 data: URL，drawImage 不会污染 canvas，toDataURL 安全。
 * ========================================================================== */
(function (global) {
  'use strict';

  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };

  function isTransparent(c) {
    return !c || c === 'transparent' || c === 'rgba(0, 0, 0, 0)' || c === 'rgba(0,0,0,0)';
  }

  /** 向上查找第一个非透明背景色 */
  function effectiveBackground(node) {
    var cur = node;
    while (cur && cur.nodeType === 1) {
      var bg = getComputedStyle(cur).backgroundColor;
      if (!isTransparent(bg)) return bg;
      cur = cur.parentElement;
    }
    return '#ffffff';
  }

  function fontOf(cs) {
    return cs.fontStyle + ' ' + cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
  }

  /** 收集单元格内需要绘制的片段（视口坐标） */
  function collectRuns(cell) {
    var runs = [];

    function pushText(node) {
      var raw = node.nodeValue;
      if (!raw || !raw.replace(/[\s\u00a0]/g, '')) return;   // 纯空白不单独绘制
      var range = document.createRange();
      range.selectNodeContents(node);
      var rects = range.getClientRects();
      if (!rects || !rects.length) return;
      var r = rects[0];
      if (!r.width && !r.height) return;
      var cs = getComputedStyle(node.parentElement || cell);
      runs.push({
        kind: 'text',
        text: raw.replace(/[\s\u00a0]+/g, ' '),
        rect: r,
        color: cs.color,
        font: fontOf(cs),
        fontSize: parseFloat(cs.fontSize) || 14,
        letterSpacing: cs.letterSpacing
      });
    }

    function walk(node) {
      for (var i = 0; i < node.childNodes.length; i++) {
        var child = node.childNodes[i];
        if (child.nodeType === 3) {
          pushText(child);
          continue;
        }
        if (child.nodeType !== 1) continue;

        var tag = child.tagName.toUpperCase();
        if (SKIP_TAGS[tag]) continue;
        if (tag === 'BR') continue;

        var cs = getComputedStyle(child);
        // 只排除真正不占位的元素；不判 visibility（隐藏容器的继承值会误伤所有子元素）
        if (cs.display === 'none') continue;

        if (tag === 'IMG') {
          var r = child.getBoundingClientRect();
          if (r.width && r.height) runs.push({ kind: 'image', el: child, rect: r });
        } else if (tag === 'SVG') {
          var r2 = child.getBoundingClientRect();
          if (r2.width && r2.height) runs.push({ kind: 'svg', el: child, rect: r2 });
        } else {
          walk(child);
        }
      }
    }

    walk(cell);
    return runs;
  }

  /**
   * 按 src 直接解码图片。
   * 不依赖离屏克隆里那个 <img> 的加载状态：克隆节点在隐藏容器中重新挂载，
   * complete/naturalWidth 在部分时序下并不可靠（会导致整张表只剩文字）。
   */
  var lastStats = null;
  var statsLog = [];
  var srcCache = new Map();

  function imageFromSrc(src) {
    if (!src) return Promise.resolve(null);
    if (srcCache.has(src)) return srcCache.get(src);
    // 用 onload/onerror 而不是 img.decode()：
    // 离屏、未挂载的 <img> 上 decode() 有可能一直不 settle，会把整条复制管线挂死。
    var p = new Promise(function (resolve) {
      var im = new Image();
      var settled = false;
      var done = function (ok) {
        if (settled) return;
        settled = true;
        resolve(ok ? im : null);
      };
      im.onload = function () { done(im.naturalWidth > 0); };
      im.onerror = function () { done(false); };
      im.src = src;
      // data: URL 可能在赋值时已同步完成，onload 不会再触发
      if (im.complete) done(im.naturalWidth > 0);
    });
    srcCache.set(src, p);
    return p;
  }

  /** 内联 SVG → Image（用于表格里尚未转成 <img> 的公式） */
  function svgToImage(svgEl) {
    return new Promise(function (resolve) {
      var xml;
      try {
        xml = new XMLSerializer().serializeToString(svgEl);
      } catch (e) {
        return resolve(null);
      }
      if (xml.indexOf('xmlns=') === -1) {
        xml = xml.replace(/^<svg/, '<svg xmlns="http://www.w3.org/2000/svg"');
      }
      var img = new Image();
      var settled = false;
      var done = function (ok) {
        if (settled) return;
        settled = true;
        resolve(ok ? img : null);
      };
      img.onload = function () { done(true); };
      img.onerror = function () { done(false); };
      setTimeout(function () { done(!!img.naturalWidth); }, 3000);
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
    });
  }

  /**
   * 表格 → PNG
   * @param {HTMLTableElement} tableEl
   * @param {{theme?:string,fontSize?:number,lineHeight?:number,accent?:string,scale?:number}} opts
   * @returns {Promise<{dataURL:string,width:number,height:number}|null>}
   */
  async function toPng(tableEl, opts) {
    opts = opts || {};
    var scale = opts.scale || 2;
    var stats = { cells: 0, textRuns: 0, imgRuns: 0, imgLoaded: 0, imgFailed: 0, w: 0, h: 0 };
    lastStats = stats;
    statsLog.push(stats);

    /* ---------- 1. 离屏克隆：取消换行与宽度压缩，取得自然尺寸 ---------- */
    var clone = tableEl.cloneNode(true);
    clone.style.width = 'auto';
    clone.style.maxWidth = 'none';
    clone.style.tableLayout = 'auto';
    clone.style.margin = '0';

    var clonedCells = clone.querySelectorAll('th,td');
    for (var i = 0; i < clonedCells.length; i++) {
      clonedCells[i].style.whiteSpace = 'nowrap';
    }
    // 关键：公式图带 max-width:100%，在自动布局的表格里会与列宽互相牵制，
    // 结果整列被压到近乎 0 宽。取消上限后表格才会撑到真实宽度。
    var clonedImgs = clone.querySelectorAll('img');
    for (var k = 0; k < clonedImgs.length; k++) {
      clonedImgs[k].style.maxWidth = 'none';
    }

    var box = document.createElement('div');
    box.className = 'preview-content';
    if (opts.theme) box.setAttribute('data-theme', opts.theme);
    // 注意：这里不能用 visibility:hidden —— 它会继承到单元格里的图片，
    // 导致 getComputedStyle(img).visibility 变成 hidden 而被误判为不可见。
    box.style.cssText = 'position:fixed;left:-99999px;top:0;width:auto;max-width:none;' +
      'opacity:0;pointer-events:none;';
    if (opts.fontSize) box.style.setProperty('--wx-font-size', opts.fontSize + 'px');
    if (opts.lineHeight) box.style.setProperty('--wx-line-height', String(opts.lineHeight));
    if (opts.accent) box.style.setProperty('--wx-accent', opts.accent);
    box.appendChild(clone);
    document.body.appendChild(box);

    try {
      var base = clone.getBoundingClientRect();
      var W = Math.ceil(base.width);
      var H = Math.ceil(base.height);
      stats.w = W; stats.h = H;
      if (!W || !H) return null;

      /* ---------- 2. 采集几何 + 绘制片段 ---------- */
      var cells = [];
      var cellEls = clone.querySelectorAll('th,td');
      for (var j = 0; j < cellEls.length; j++) {
        var c = cellEls[j];
        var cr = c.getBoundingClientRect();
        var ccs = getComputedStyle(c);
        stats.cells++;
        stats.domImgs = (stats.domImgs || 0) + c.querySelectorAll("img").length;
        cells.push({
          x: cr.left - base.left,
          y: cr.top - base.top,
          w: cr.width,
          h: cr.height,
          bg: ccs.backgroundColor,
          borderColor: ccs.borderTopColor || '#e6e8eb',
          borderWidth: parseFloat(ccs.borderTopWidth) || 1,
          runs: collectRuns(c).map(function (run) {
            return {
              kind: run.kind,
              text: run.text,
              el: run.el,
              color: run.color,
              font: run.font,
              fontSize: run.fontSize,
              letterSpacing: run.letterSpacing,
              x: run.rect.left - base.left,
              y: run.rect.top - base.top,
              w: run.rect.width,
              h: run.rect.height
            };
          })
        });
      }

      /* ---------- 3. 预载所有图片 ---------- */
      var drawables = new Map();
      for (var m = 0; m < cells.length; m++) {
        var runs = cells[m].runs;
        for (var n = 0; n < runs.length; n++) {
          var run = runs[n];
          if (run.kind === 'image') {
            stats.imgRuns++;
            var src = run.el.currentSrc || run.el.getAttribute('src') || '';
            var decoded = await imageFromSrc(src);
            if (decoded) { drawables.set(run, decoded); stats.imgLoaded++; }
            else { stats.imgFailed++; }
          } else if (run.kind === 'svg') {
            var svgImg = await svgToImage(run.el);
            if (svgImg) drawables.set(run, svgImg);
          } else {
            stats.textRuns++;
          }
        }
      }

      /* ---------- 4. 画布 ---------- */
      var MAX_SIDE = 16000;                     // 浏览器 canvas 边长上限约 16k
      var s = Math.min(scale, MAX_SIDE / Math.max(W, H));
      if (!(s > 0)) s = 1;
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(W * s));
      canvas.height = Math.max(1, Math.round(H * s));
      var ctx = canvas.getContext('2d');
      ctx.setTransform(s, 0, 0, s, 0, 0);

      var bg = effectiveBackground(tableEl);
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, W, H);

      // 4.1 单元格底色
      for (var a = 0; a < cells.length; a++) {
        var cell = cells[a];
        if (!isTransparent(cell.bg)) {
          ctx.fillStyle = cell.bg;
          ctx.fillRect(cell.x, cell.y, cell.w, cell.h);
        }
      }

      // 4.2 网格线：每格只画上、左，最外圈补下、右，避免共享边被画两遍
      var maxRight = 0, maxBottom = 0;
      for (var b = 0; b < cells.length; b++) {
        maxRight = Math.max(maxRight, cells[b].x + cells[b].w);
        maxBottom = Math.max(maxBottom, cells[b].y + cells[b].h);
      }
      for (var d = 0; d < cells.length; d++) {
        var cc = cells[d];
        if (isTransparent(cc.borderColor)) continue;
        var lw = Math.max(0.5, cc.borderWidth);
        ctx.strokeStyle = cc.borderColor;
        ctx.lineWidth = lw;
        ctx.beginPath();
        ctx.moveTo(cc.x, cc.y + lw / 2);
        ctx.lineTo(cc.x + cc.w, cc.y + lw / 2);
        ctx.moveTo(cc.x + lw / 2, cc.y);
        ctx.lineTo(cc.x + lw / 2, cc.y + cc.h);
        if (Math.abs(cc.x + cc.w - maxRight) < 1) {
          ctx.moveTo(cc.x + cc.w - lw / 2, cc.y);
          ctx.lineTo(cc.x + cc.w - lw / 2, cc.y + cc.h);
        }
        if (Math.abs(cc.y + cc.h - maxBottom) < 1) {
          ctx.moveTo(cc.x, cc.y + cc.h - lw / 2);
          ctx.lineTo(cc.x + cc.w, cc.y + cc.h - lw / 2);
        }
        ctx.stroke();
      }

      // 4.3 内容最后画：文字永远不会被相邻单元格底色盖住
      var supportsSpacing = ('letterSpacing' in ctx);
      for (var e = 0; e < cells.length; e++) {
        var cr2 = cells[e];
        for (var f = 0; f < cr2.runs.length; f++) {
          var rn = cr2.runs[f];
          if (rn.kind === 'text') {
            ctx.fillStyle = rn.color || '#222222';
            ctx.font = rn.font;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            if (supportsSpacing) {
              ctx.letterSpacing = (!rn.letterSpacing || rn.letterSpacing === 'normal')
                ? '0px' : rn.letterSpacing;
            }
            ctx.fillText(rn.text, rn.x, rn.y + rn.h / 2);
          } else {
            var img = drawables.get(rn);
            if (img) {
              try {
                ctx.drawImage(img, rn.x, rn.y, rn.w, rn.h);
              } catch (err) { /* 单张图片失败不影响整表 */ }
            }
          }
        }
      }

      var dataURL;
      try {
        dataURL = canvas.toDataURL('image/png');
      } catch (err) {
        // 跨域图片会污染画布，此时放弃转图，让表格保持原生（公式仍以 <img> 呈现）
        return null;
      }
      return { dataURL: dataURL, width: W, height: H };
    } finally {
      if (box.parentNode) box.parentNode.removeChild(box);
    }
  }

  global.WxTableShot = {
    toPng: toPng,
    effectiveBackground: effectiveBackground,
    lastStats: function () { return lastStats; },
    statsLog: function () { return statsLog; },
    resetStats: function () { statsLog = []; lastStats = null; }
  };
})(window);
