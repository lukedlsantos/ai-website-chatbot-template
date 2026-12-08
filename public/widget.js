/* Website chat widget (no dependencies).
 * The Worker serves it at /widget.js with your business.js settings built in, so a site needs one tag:
 *   <script src="https://YOUR-WORKER.workers.dev/widget.js" defer></script>
 * A page can still override any setting with window.SiteChat = {...} before that tag; see DEFAULTS.
 * It talks to the chat endpoint (src/chat-core.js), which streams newline-delimited JSON events. */
(function () {
  'use strict';
  if (window.__siteChatLoaded) return;
  window.__siteChatLoaded = true;

  var DEFAULTS = {
    endpoint: '/api/chat',
    title: 'Ask me anything',
    subtitle: 'AI assistant',
    launcherLabel: 'Ask me anything',
    greeting: 'Hi! Ask me anything about this site.',
    suggestions: [],
    placeholder: 'Type a message',
    note: 'AI assistant. It can make mistakes.',
    fallbackEmail: '',
    sentNote: 'Message sent. Expect a reply by email.',
    resetLabel: 'Start a new chat',
    stallMs: 60000, // give up when the answer stops arriving for this long (the server gives up sooner)
    storageKey: 'site-chat',
    waitForClass: '', // a class on <html> that hides the launcher until it goes away (an intro)
    delayMs: 800,
    zIndex: 65,
    openZIndex: 2147483000, // above headers and menus while the chat is open
    bottomLift: 0, // px to raise the launcher at the very end of the page (clears footer links)
    launcher: true, // false: no built-in button; the page opens the chat itself (window.SiteChat.open())
    extra: null, // optional function returning { key: 'string' } sent with each chat (the server's meta.extra)
    offset: { bottom: '20px', right: '20px' },
    theme: {},
  };
  var THEME = {
    font: 'inherit',
    panel: '#ffffff',
    fg: '#1b1830',
    muted: '#6b6680',
    line: 'rgba(27,24,48,.12)',
    accent: '#1b1830',
    accentFg: '#ffffff',
    userBubble: '#1b1830',
    userFg: '#ffffff',
    botBubble: '#f2eff5',
    botFg: '#1b1830',
    chip: '#f2eff5',
    chipFg: '#1b1830',
    launcher: '#1b1830',
    launcherFg: '#ffffff',
    dot: '#ffd27d',
    radius: '20px',
    bubbleRadius: '16px',
    shadow: '0 24px 60px -18px rgba(17,15,31,.45)',
  };

  var cfg = Object.assign({}, DEFAULTS, window.SiteChat || {});
  cfg.offset = Object.assign({}, DEFAULTS.offset, cfg.offset);
  var theme = Object.assign({}, THEME, cfg.theme);

  // ---- storage (per tab, survives page changes; can be blocked, so always guarded) ----
  function load() {
    try {
      var saved = JSON.parse(sessionStorage.getItem(cfg.storageKey) || 'null');
      if (saved && Array.isArray(saved.messages)) return saved;
    } catch { /* storage blocked */ }
    return { messages: [], open: false };
  }
  function save() {
    try {
      sessionStorage.setItem(cfg.storageKey, JSON.stringify({ messages: state.messages.slice(-40), open: state.open }));
    } catch { /* storage blocked */ }
  }
  var state = load();
  state.busy = false;

  // ---- tiny, safe markdown: escape first, then bold, links, bullets, paragraphs ----
  function esc(s) {
    return s.replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function safeHref(url) {
    // Web, email and phone links, or a path on this site ("/about", not "//elsewhere.com").
    return /^(https?:|mailto:|tel:)/i.test(url) || /^\/(?![/\\])/.test(url) ? url : null;
  }
  function isExternal(href) {
    if (!/^https?:/i.test(href)) return false;
    try { return new URL(href).origin !== location.origin; } catch { return true; }
  }
  /* eslint-disable no-control-regex */
  function inline(s) {
    var out = esc(s.replace(/\u0000/g, ''));
    var links = [];
    // Links are swapped for \u0000N\u0000 markers while the other passes run, so they're never linked twice.
    function hold(html) { links.push(html); return '\u0000' + (links.length - 1) + '\u0000'; }
    // [text](url) first; held aside so the bare-link passes below never touch them.
    // Models sometimes pad the url with spaces, as in [Work]( /work ), or copy a "url:" label from
    // their instructions, as in [Work](url: /work), so both are allowed.
    out = out.replace(/\[([^\]]+)\]\(\s*(?:url:\s*)?([^)\s]+)\s*\)/gi, function (m, text, url) {
      var href = safeHref(url.replace(/&amp;/g, '&'));
      if (!href) return text;
      return hold('<a href="' + esc(href) + '"' + (isExternal(href) ? ' target="_blank" rel="noopener"' : '') + '>' + text + '</a>');
    });
    out = out.replace(/(^|[\s(])(https?:\/\/[^\s<)\u0000]+[^\s<).,!?:;'"\u0000])/g, function (m, pre, url) {
      return pre + hold('<a href="' + url + '" target="_blank" rel="noopener">' + url.replace(/^https?:\/\//, '') + '</a>');
    });
    out = out.replace(/(^|[\s(])([\w.+-]+@[\w-]+\.[\w.-]*\w)/g, function (m, pre, mail) {
      return pre + hold('<a href="mailto:' + mail + '">' + mail + '</a>');
    });
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return out.replace(/\u0000(\d+)\u0000/g, function (m, i) { return links[+i]; });
  }
  /* eslint-enable no-control-regex */
  var LIST_RE = /^\s*([-*\u2022]|\d+[.)])\s+/;
  function render(text) {
    // Paragraphs split on blank lines; runs of "- " or "1." lines inside them become lists.
    return text.replace(/\r/g, '').split(/\n{2,}/).map(function (block) {
      var html = '', para = [], items = [], ordered = false;
      function flushPara() { if (para.length) html += '<p>' + para.map(inline).join('<br>') + '</p>'; para = []; }
      function flushList() {
        if (items.length) html += (ordered ? '<ol>' : '<ul>') + items.join('') + (ordered ? '</ol>' : '</ul>');
        items = [];
      }
      block.split('\n').forEach(function (line) {
        if (!line.trim()) return;
        if (LIST_RE.test(line)) {
          flushPara();
          if (!items.length) ordered = /^\s*\d/.test(line);
          items.push('<li>' + inline(line.replace(LIST_RE, '')) + '</li>');
        } else {
          flushList();
          para.push(line);
        }
      });
      flushPara();
      flushList();
      return html;
    }).join('');
  }

  // ---- DOM ----
  var host = document.createElement('div');
  host.id = 'site-chat';
  host.setAttribute('data-lenis-prevent', '');
  host.style.cssText = 'position:fixed;z-index:' + cfg.zIndex + ';right:0;bottom:0;width:0;height:0;';
  var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;

  var vars = Object.keys(theme)
    .map(function (k) { return '--' + k.replace(/[A-Z]/g, function (c) { return '-' + c.toLowerCase(); }) + ':' + theme[k]; })
    .join(';');

  var css =
    ':host{all:initial}' +
    '*{box-sizing:border-box}' +
    '.wrap{' + vars + ';font-family:var(--font);color:var(--fg);-webkit-font-smoothing:antialiased;font-size:15px;line-height:1.45}' +
    '.launch{position:fixed;right:' + cfg.offset.right + ';bottom:' + cfg.offset.bottom + ';display:flex;align-items:center;gap:10px;height:48px;padding:0 18px 0 14px;border:0;border-radius:999px;background:var(--launcher);color:var(--launcher-fg);font:inherit;font-weight:500;font-size:15px;letter-spacing:-.01em;cursor:pointer;box-shadow:var(--shadow);transition:transform .35s cubic-bezier(.2,.8,.2,1),opacity .35s;opacity:0;transform:translateY(16px) scale(.96);pointer-events:none}' +
    '.launch.show{opacity:1;transform:none;pointer-events:auto}' +
    '.launch.show.lift{transform:translateY(-' + (cfg.bottomLift || 0) + 'px)}' +
    '.launch:hover{transform:translateY(-2px)}' +
    '.launch:focus-visible,.x:focus-visible,.new:focus-visible,.send:focus-visible,.chip:focus-visible{outline:2px solid var(--dot);outline-offset:2px}' +
    '.launch .ico{display:none}.launch .pip{position:relative;width:10px;height:10px;border-radius:50%;background:var(--dot)}' +
    '.launch .pip:after{content:"";position:absolute;inset:-4px;border-radius:50%;border:2px solid var(--dot);opacity:.5;animation:ping 2.4s ease-out infinite}' +
    '@keyframes ping{0%{transform:scale(.6);opacity:.6}80%,100%{transform:scale(1.6);opacity:0}}' +
    '.panel{position:fixed;right:var(--sc-right,' + cfg.offset.right + ');bottom:var(--sc-bottom,' + cfg.offset.bottom + ');width:var(--sc-width,min(400px,calc(100vw - 32px)));height:min(620px,calc(100vh - 120px));height:var(--sc-height,min(620px,calc(100dvh - 120px)));display:flex;flex-direction:column;background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);overflow:hidden;transform-origin:100% 100%;transition:transform .35s cubic-bezier(.2,.8,.2,1),opacity .25s;opacity:0;transform:translateY(12px) scale(.97);pointer-events:none;visibility:hidden}' +
    '.panel.open{opacity:1;transform:none;pointer-events:auto;visibility:visible}' +
    '.head{display:flex;align-items:center;gap:12px;padding:16px 16px 14px 18px;border-bottom:1px solid var(--line)}' +
    '.head .pip{flex:none;width:10px;height:10px;border-radius:50%;background:var(--dot)}' +
    '.head .t{flex:1;min-width:0}' +
    '.head b{display:block;font-weight:600;font-size:16px;letter-spacing:-.02em}' +
    '.head small{display:block;color:var(--muted);font-size:12.5px}' +
    '.x{flex:none;width:34px;height:34px;border:0;border-radius:50%;background:transparent;color:var(--fg);cursor:pointer;display:grid;place-items:center}' +
    '.x:hover{background:var(--chip)}.x[hidden]{display:none}' +
    '.log{flex:1;overflow-y:auto;overscroll-behavior:contain;padding:18px 16px 8px;display:flex;flex-direction:column;gap:10px;scroll-behavior:smooth}' +
    '.msg{max-width:86%;padding:10px 14px;border-radius:var(--bubble-radius);word-wrap:break-word;overflow-wrap:anywhere}' +
    '.msg p{margin:0}.msg>*+*{margin-top:6px}' +
    '.msg ul,.msg ol{margin:0;padding-left:20px}.msg li+li{margin-top:3px}' +
    '.msg a{color:inherit;text-decoration:underline;text-underline-offset:3px}' +
    '.bot{align-self:flex-start;background:var(--bot-bubble);color:var(--bot-fg);border-bottom-left-radius:6px}' +
    '.user{align-self:flex-end;background:var(--user-bubble);color:var(--user-fg);border-bottom-right-radius:6px;white-space:pre-wrap}' +
    '.sys{align-self:center;font-size:12.5px;color:var(--muted);text-align:center;padding:2px 8px}' +
    '.sys.ok:before{content:"✓ ";color:inherit}' +
    '.dots{display:inline-flex;gap:4px;padding:4px 0}.dots i{width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.35;animation:bl 1.2s infinite}' +
    '.dots i:nth-child(2){animation-delay:.15s}.dots i:nth-child(3){animation-delay:.3s}' +
    '@keyframes bl{0%,60%,100%{opacity:.25;transform:none}30%{opacity:.9;transform:translateY(-2px)}}' +
    '.chips{display:flex;flex-wrap:wrap;gap:8px;padding:4px 16px 10px}' +
    '.chip{border:1px solid var(--line);background:var(--chip);color:var(--chip-fg);font:inherit;font-size:13.5px;padding:7px 12px;border-radius:999px;cursor:pointer;text-align:left}' +
    '.chip:hover{border-color:var(--fg)}' +
    'form{display:flex;align-items:flex-end;gap:8px;margin:0;padding:10px 12px 8px 14px;border-top:1px solid var(--line)}' +
    'textarea{flex:1;resize:none;border:0;outline:0;background:transparent;color:var(--fg);font:inherit;font-size:16px;line-height:1.4;max-height:120px;padding:9px 2px;border-radius:8px}' +
    'textarea::placeholder{color:var(--muted)}' +
    '.send{flex:none;width:40px;height:40px;border:0;border-radius:50%;background:var(--accent);color:var(--accent-fg);cursor:pointer;display:grid;place-items:center;transition:opacity .2s}' +
    '.send:disabled{opacity:.35;cursor:default}' +
    '.note{padding:0 16px 10px;font-size:11.5px;color:var(--muted)}' +
    // Touch screens: 44px tap areas around the small buttons, without changing how they look.
    '@media (pointer:coarse){.x,.chip,.send{position:relative}.x:after,.chip:after,.send:after{content:"";position:absolute;border-radius:inherit}.x:after{inset:-5px}.chip:after{inset:-4px -2px}.send:after{inset:-2px}}' +
    '@media (max-width:520px){.launch{width:52px;height:52px;padding:0;justify-content:center}.launch .ll{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}.launch .ico{display:block}.launch .pip{position:absolute;top:11px;right:11px;width:9px;height:9px}textarea{font-size:16px}.panel{right:0;bottom:var(--sc-kb,0px);width:100vw;height:var(--sc-vvh,100%);border-radius:0;border:0}.launch{right:' + cfg.offset.right + '}}' +
    '@media (prefers-reduced-motion:reduce){.launch,.panel,.log{transition:none;scroll-behavior:auto}.launch .pip:after,.dots i{animation:none}}';

  var ICON_CLOSE = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  var ICON_NEW = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.4-5.7M4 4v4h4"/></svg>';
  var ICON_SEND = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';

  root.innerHTML =
    '<style>' + css + '</style>' +
    '<div class="wrap">' +
    '<button class="launch" part="launch" type="button" aria-haspopup="dialog" aria-expanded="false"><span class="pip" aria-hidden="true"></span>' +
    '<svg class="ico" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4A1.5 1.5 0 0 1 4 14.5z"/></svg>' +
    '<span class="ll"></span></button>' +
    '<section class="panel" part="panel" role="dialog" aria-modal="false" aria-labelledby="sc-title">' +
    '<div class="head" part="head"><span class="pip" part="pip" aria-hidden="true"></span><div class="t"><b id="sc-title" part="title"></b><small class="sub" part="subtitle"></small></div>' +
    '<button class="x new" part="button new" type="button" hidden>' + ICON_NEW + '</button>' +
    '<button class="x close" part="button close" type="button" aria-label="Close chat">' + ICON_CLOSE + '</button></div>' +
    '<div class="log" part="log" role="log" aria-live="polite"></div>' +
    '<div class="chips" part="chips"></div>' +
    '<form part="form"><label style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)" for="sc-in">Message</label>' +
    '<textarea id="sc-in" rows="1" maxlength="1500"></textarea>' +
    '<button class="send" part="send" type="submit" aria-label="Send" disabled>' + ICON_SEND + '</button></form>' +
    '<div class="note" part="note"></div>' +
    '</section></div>';

  function $(sel) { return root.querySelector(sel); }
  var launch = $('.launch'), panel = $('.panel'), log = $('.log'), chips = $('.chips');
  var form = $('form'), input = $('textarea'), sendBtn = $('.send'), closeBtn = $('.close'), newBtn = $('.new');
  newBtn.setAttribute('aria-label', cfg.resetLabel);
  newBtn.title = cfg.resetLabel;
  $('.ll').textContent = cfg.launcherLabel;
  $('#sc-title').textContent = cfg.title;
  $('.sub').textContent = cfg.subtitle;
  $('.note').textContent = cfg.note;
  input.placeholder = cfg.placeholder;

  function scrollDown() { log.scrollTop = log.scrollHeight; }

  function bubble(role, text) {
    var el = document.createElement('div');
    el.className = 'msg ' + (role === 'user' ? 'user' : 'bot');
    el.setAttribute('part', role === 'user' ? 'msg user' : 'msg bot');
    if (role === 'user') el.textContent = text;
    else el.innerHTML = render(text);
    log.appendChild(el);
    return el;
  }
  function sysNote(text, ok) {
    var el = document.createElement('div');
    el.className = 'sys' + (ok ? ' ok' : '');
    el.textContent = text;
    log.appendChild(el);
    scrollDown();
  }

  function drawChips() {
    chips.innerHTML = '';
    var fresh = !state.messages.some(function (m) { return m.role === 'user'; });
    if (!fresh || !cfg.suggestions.length) { chips.style.display = 'none'; return; }
    chips.style.display = '';
    cfg.suggestions.forEach(function (s) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = s;
      b.setAttribute('part', 'chip');
      b.addEventListener('click', function () { ask(s); });
      chips.appendChild(b);
    });
  }

  function drawLog() {
    log.innerHTML = '';
    bubble('assistant', cfg.greeting);
    state.messages.forEach(function (m) {
      if (m.role === 'note') sysNote(m.content, true);
      else bubble(m.role, m.content);
    });
    drawChips();
    newBtn.hidden = !state.messages.length;
    scrollDown();
  }

  // The page can follow the chat: window 'sitechat:state' events carry { open, busy }.
  function announce() {
    try {
      window.dispatchEvent(new CustomEvent('sitechat:state', { detail: { open: state.open, busy: state.busy } }));
    } catch { /* very old browsers: no CustomEvent constructor */ }
  }
  var opener = null; // what had focus before the chat opened, to hand focus back on close
  function setOpen(open) {
    if (open && !state.open) {
      var a = document.activeElement;
      opener = a && a !== document.body && a !== host ? a : null;
    }
    state.open = open;
    panel.classList.toggle('open', open);
    panel.setAttribute('part', open ? 'panel open' : 'panel'); // pages can style ::part(panel open)
    host.style.zIndex = String(open ? cfg.openZIndex : cfg.zIndex);
    launch.setAttribute('aria-expanded', String(open));
    launch.style.visibility = open ? 'hidden' : '';
    save();
    if (open) {
      scrollDown();
      setTimeout(function () { input.focus({ preventScroll: true }); }, 60);
    } else if (root.activeElement || document.activeElement === host) {
      if (opener && opener.isConnected && opener.getClientRects().length) opener.focus({ preventScroll: true });
      else if (cfg.launcher) launch.focus({ preventScroll: true });
      else host.blur();
    }
    announce();
  }

  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 120) + 'px';
    sendBtn.disabled = state.busy || !input.value.trim();
  }

  // The page's own context for the server (cfg.extra), never allowed to break sending.
  function extraBody() {
    if (typeof cfg.extra !== 'function') return undefined;
    try {
      var x = cfg.extra();
      return x && typeof x === 'object' ? x : undefined;
    } catch {
      return undefined;
    }
  }

  function transcript() {
    // A sent inquiry goes back as a bot line, so the model knows it already went and doesn't send it twice.
    return state.messages
      .map(function (m) {
        if (m.role === 'note') return { role: 'assistant', content: '(I sent the visitor\'s message to the owner.)' };
        return { role: m.role, content: m.content };
      })
      .filter(function (m) { return m.role === 'user' || m.role === 'assistant'; })
      .slice(-24);
  }

  function fail(el, text) {
    var msg = text || "Sorry, I couldn't answer that just now.";
    if (cfg.fallbackEmail) msg += ' You can also email ' + cfg.fallbackEmail + '.';
    el.innerHTML = render(msg);
    scrollDown();
  }

  function ask(text) {
    text = String(text || '').trim();
    if (!text || state.busy) return;
    state.busy = true;
    announce();
    state.messages.push({ role: 'user', content: text });
    save();
    bubble('user', text);
    chips.style.display = 'none';
    newBtn.hidden = false;
    input.value = '';
    autosize();

    var el = bubble('assistant', '');
    el.innerHTML = '<span class="dots" aria-label="Typing"><i></i><i></i><i></i></span>';
    scrollDown();

    var answer = '';
    var pending = false;
    function paint() {
      pending = false;
      el.innerHTML = render(answer);
      var nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
      if (nearBottom) scrollDown();
    }

    // Stop waiting if nothing arrives for stallMs (a hung connection would otherwise spin forever).
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var stall = null;
    function armStall() {
      clearTimeout(stall);
      if (ctrl) stall = setTimeout(function () { ctrl.abort(); }, cfg.stallMs);
    }
    armStall();

    fetch(cfg.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: transcript(), page: location.pathname, extra: extraBody() }),
      signal: ctrl ? ctrl.signal : undefined,
    })
      .then(function (res) {
        if (!res.ok || !res.body) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            var e = new Error(res.status === 429 && data.error ? data.error : '');
            e.friendly = true; // our own wording, safe to show (unlike "Failed to fetch")
            throw e;
          });
        }
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buffer = '';
        var errored = false;
        var finished = false;
        function handle(line) {
          if (!line.trim()) return;
          var ev;
          try { ev = JSON.parse(line); } catch { return; } // skip a malformed line
          if (ev.type === 'text') {
            answer += ev.text;
            if (!pending) { pending = true; requestAnimationFrame(paint); }
          } else if (ev.type === 'inquiry' && ev.ok) {
            var note = cfg.sentNote;
            state.messages.push({ role: 'note', content: note });
            log.insertBefore(Object.assign(document.createElement('div'), { className: 'sys ok', textContent: note }), el);
          } else if (ev.type === 'done') {
            finished = true;
          } else if (ev.type === 'error') {
            errored = true;
            if (!answer) fail(el, ev.message);
          }
        }
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) {
              handle(buffer);
              // The connection closed without "done": the host cut the answer short.
              if (!finished && answer.trim()) answer += '\n\n(The answer was cut off. Please ask again.)';
              return errored;
            }
            armStall();
            buffer += decoder.decode(r.value, { stream: true });
            var lines = buffer.split('\n');
            buffer = lines.pop();
            lines.forEach(handle);
            return pump();
          });
        }
        return pump();
      })
      .then(function () {
        if (answer.trim()) {
          paint();
          state.messages.push({ role: 'assistant', content: answer.trim() });
        } else if (el.querySelector('.dots')) {
          fail(el);
        }
      })
      .catch(function (err) {
        if (answer.trim()) {
          answer += '\n\n(The answer was cut off. Please ask again.)';
          paint();
          state.messages.push({ role: 'assistant', content: answer.trim() });
        } else {
          fail(el, err && err.friendly ? err.message : '');
        }
      })
      .then(function () {
        clearTimeout(stall);
        state.busy = false;
        save();
        autosize();
        announce();
      });
  }

  launch.addEventListener('click', function () { setOpen(true); });
  closeBtn.addEventListener('click', function () { setOpen(false); });
  newBtn.addEventListener('click', function () {
    if (state.busy) return;
    state.messages = [];
    save();
    drawLog();
    input.focus({ preventScroll: true });
  });
  root.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && state.open) { e.stopPropagation(); setOpen(false); }
  });
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      ask(input.value);
    }
  });
  form.addEventListener('submit', function (e) { e.preventDefault(); ask(input.value); });

  // Other scripts can open it, e.g. a "Chat with us" link: window.SiteChat.open()
  window.SiteChat = Object.assign(window.SiteChat || {}, {
    open: function () { setOpen(true); },
    close: function () { setOpen(false); },
    toggle: function () { setOpen(!state.open); },
    isOpen: function () { return state.open; },
    isBusy: function () { return state.busy; },
  });

  // Phones: the on-screen keyboard covers the bottom of the layout viewport without resizing it (iOS),
  // so the panel follows the visible part: --sc-kb is how much the keyboard covers, --sc-vvh what's left.
  var vv = window.visualViewport;
  function fitViewport() {
    if (!vv) return;
    var kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    host.style.setProperty('--sc-kb', kb + 'px');
    host.style.setProperty('--sc-vvh', Math.round(vv.height) + 'px');
  }
  if (vv) {
    vv.addEventListener('resize', fitViewport);
    vv.addEventListener('scroll', fitViewport);
  }

  function mount() {
    document.body.appendChild(host);
    fitViewport();
    drawLog();
    if (state.open) setOpen(true);
    var html = document.documentElement;
    if (!cfg.launcher) launch.style.display = 'none';
    function reveal() { if (cfg.launcher) setTimeout(function () { launch.classList.add('show'); }, cfg.delayMs); }
    if (cfg.bottomLift) {
      var ticking = false;
      var check = function () {
        ticking = false;
        var se = document.scrollingElement || html;
        launch.classList.toggle('lift', se.scrollHeight - (se.scrollTop + innerHeight) < 160);
      };
      addEventListener('scroll', function () { if (!ticking) { ticking = true; requestAnimationFrame(check); } }, { passive: true });
      addEventListener('resize', check);
      check();
    }
    if (cfg.waitForClass && html.classList.contains(cfg.waitForClass)) {
      var obs = new MutationObserver(function () {
        if (!html.classList.contains(cfg.waitForClass)) { obs.disconnect(); reveal(); }
      });
      obs.observe(html, { attributes: true, attributeFilter: ['class'] });
      setTimeout(function () { obs.disconnect(); reveal(); }, 8000); // never stay hidden
    } else {
      reveal();
    }
  }
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount);
})();
