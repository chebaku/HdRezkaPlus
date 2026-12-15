// ==UserScript==
// @name         RezkaPlus
// @namespace    https://www.youtube.com/watch?v=dQw4w9WgXcQ
// @version      1.2.1
// @description  Встраивает плеер Kinobox напрямую (зеркала через kinopoisk.film, с опциональным прокси) на Rezka
// @author       Cheba
// @match        *://*.hdrezka.ag/*
// @match        *://*.rezka.ag/*
// @match        *://*.rezka.fi/*
// @match        *://*.hdrezka.la/*
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @connect      kinopoisk.film
// @connect      fbfind.online
// @connect      kinokino.red
// @connect      brogiro.lol
// @connect      akter-black.com
// @connect      fbcdnplayer.com
// @connect      *
// @run-at       document-start
// ==/UserScript==

(function() {
    'use strict';

    // =========================================================================
    // НАСТРОЙКИ ПРОКСИ (необязательно)
    // По умолчанию скрипт работает напрямую (оставьте PROXY_URL пустым '').
    // Если зеркала или API заблокированы провайдером, укажите свой CORS-прокси:
    //   const PROXY_URL = 'https://your-proxy.example.com/';
    // или в формате с query-параметром:
    //   const PROXY_URL = 'https://your-proxy.example.com/?url=';
    // =========================================================================
    const PROXY_URL = '';

    const MIRROR_ENTRY_URL = 'https://kinopoisk.film/';
    const FALLBACK_ENTRY_URL = 'https://kinokino.red/';
    const EXTERNAL_IDS_URL = 'https://akter-black.com/externalids';
    const MAX_ATTEMPTS = 3;
    const BACKOFF_MS = [500, 1000];
    const FETCH_TIMEOUT_MS = 10000;
    const OBSERVER_DELAY_MS = 250;

    let cachedMirrorPlan = null;
    const cachedAssets = new Map();

    const GARBAGE_SELECTOR = [
        '[id^="brnd"]',
        '[id^="ibrnd"]',
        '[class^="brnd"]',
        'iframe[src*="schulist.link"]',
        'div[style*="position: fixed"]:has(img[src*="schulist.link"])',
        '#player.b-player > a[href^="/help/"][style*="background-image"]',
        '.wide.b-dwnapp',
        '.b-content__main > div[style^="height: 250px"]',
        '.b-content__main > div[id]:not([class]):empty',
        '.b-post__support_holder',
        '.tooltipstered.hd-tooltip.b-post__support_holder_report',
        '.b-post__social_holder_wrapper',
        '.b-post__social_holder',
        '.vk-group',
        '.vk-group__header',
        '.b-footer__social',
        '#vk_groups',
        '#vk_widget',
        '[id^="vkwidget"]',
        '.b-sharing-social'
    ].join(',');

    const style = document.createElement('style');
    style.textContent = `${GARBAGE_SELECTOR}{display:none!important;visibility:hidden!important}@keyframes frkp-spin{to{transform:rotate(360deg)}}@keyframes frkp-fadeout{from{opacity:1}to{opacity:0}}`;

    const injectStyle = () => {
        if (style.isConnected) return;
        const target = document.head || document.documentElement;
        if (target) target.appendChild(style);
    };
    injectStyle();

    const createAbortError = () => {
        try {
            return new DOMException('Aborted', 'AbortError');
        } catch {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            return err;
        }
    };

    const sleep = (ms, signal) => new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(createAbortError());
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError());
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });

    const getProxyBase = () => {
        const proxy = PROXY_URL.trim();
        if (!proxy) return '';
        return /[/?=&]$/.test(proxy) ? proxy : `${proxy}/`;
    };

    const applyProxy = url => {
        const proxy = getProxyBase();
        if (!proxy) return url;
        return proxy.endsWith('=') ? `${proxy}${encodeURIComponent(url)}` : `${proxy}${url}`;
    };

    const unwrapProxyUrl = url => {
        if (!url) return '';
        const proxy = getProxyBase();
        if (!proxy || !url.startsWith(proxy)) return url;
        const rest = url.slice(proxy.length);
        return proxy.endsWith('=') ? decodeURIComponent(rest) : rest;
    };

    const getGmRequester = () => {
        if (typeof GM_xmlhttpRequest === 'function') return GM_xmlhttpRequest;
        if (typeof GM !== 'undefined' && typeof GM.xmlHttpRequest === 'function') {
            return GM.xmlHttpRequest.bind(GM);
        }
        return null;
    };

    const requestViaGM = (gmRequester, requestUrl, signal) => new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(createAbortError());
            return;
        }

        let settled = false;
        let reqHandle = null;
        let timer = null;

        const cleanup = () => {
            if (timer) clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        };

        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            cleanup();
            fn(value);
        };

        const onAbort = () => {
            try { reqHandle?.abort?.(); } catch {}
            finish(reject, createAbortError());
        };

        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
            try { reqHandle?.abort?.(); } catch {}
            finish(reject, new Error('Request timeout'));
        }, FETCH_TIMEOUT_MS);

        try {
            reqHandle = gmRequester({
                method: 'GET',
                url: requestUrl,
                timeout: FETCH_TIMEOUT_MS,
                onload: res => finish(resolve, {
                    status: res.status,
                    statusText: res.statusText || '',
                    responseText: res.responseText ?? '',
                    finalUrl: res.finalUrl || requestUrl
                }),
                onerror: err => finish(reject, new Error(err?.error || err?.statusText || 'Network error')),
                ontimeout: () => finish(reject, new Error('Request timeout')),
                onabort: () => finish(reject, createAbortError())
            });
        } catch (err) {
            finish(reject, err);
        }
    });

    const requestViaFetch = async (requestUrl, signal) => {
        const controller = new AbortController();
        let timedOut = false;
        const timeout = setTimeout(() => {
            timedOut = true;
            controller.abort('timeout');
        }, FETCH_TIMEOUT_MS);
        const onAbort = () => controller.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            const res = await fetch(requestUrl, { signal: controller.signal });
            return {
                status: res.status,
                statusText: res.statusText || '',
                responseText: await res.text(),
                finalUrl: res.url || requestUrl
            };
        } catch (err) {
            if (timedOut) {
                const timeoutErr = new Error('Request timeout');
                timeoutErr.isTimeout = true;
                throw timeoutErr;
            }
            throw err;
        } finally {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', onAbort);
        }
    };

    const requestText = async (url, signal, options = {}) => {
        const targetUrl = applyProxy(url);
        const gmRequester = getGmRequester();
        const canFetch = typeof fetch === 'function';
        const tryFetchFirst = canFetch && (Boolean(getProxyBase()) || Boolean(options.preferFetch) || !gmRequester);

        let res;
        if (tryFetchFirst) {
            try {
                res = await requestViaFetch(targetUrl, signal);
            } catch (err) {
                if (signal?.aborted || err?.isTimeout || !gmRequester) throw err;
                res = await requestViaGM(gmRequester, targetUrl, signal);
            }
        } else if (gmRequester) {
            res = await requestViaGM(gmRequester, targetUrl, signal);
        } else {
            throw new Error('HTTP transport unavailable');
        }

        const accepted = (res.status >= 200 && res.status < 300) ||
            (typeof options.acceptResponse === 'function' && options.acceptResponse(res));
        if (!accepted) {
            throw new Error(`HTTP ${res.status || 0}`);
        }
        return res;
    };

    const stopAndRemove = el => {
        const media = el.matches('video, audio') ? [el] : el.querySelectorAll('video, audio');
        media.forEach(player => {
            player.pause();
            player.removeAttribute('src');
            player.load();
        });
        el.remove();
    };

    const cleanAndStretch = () => {
        document.querySelectorAll(GARBAGE_SELECTOR).forEach(stopAndRemove);

        document.querySelectorAll('#player a, #player button').forEach(el => {
            if (!/^Перейти на Premium\b/.test(el.textContent.trim())) return;
            const wrapper = el.parentElement;
            (wrapper && /^Перейти на Premium\b/.test(wrapper.textContent.trim()) ? wrapper : el).remove();
        });

        if (document.body?.classList.contains('has-brand')) {
            document.body.style.setProperty('padding-top', '0', 'important');
        }

        const contentTable = document.querySelector('.b-content__columns');
        if (contentTable) {
            contentTable.style.width = '100%';
            contentTable.style.display = 'table';
        }
        const main = document.querySelector('.b-content__main');
        if (main) {
            main.style.float = 'none';
            main.style.width = 'auto';
        }
    };

    const getPageIds = () => {
        const ids = { kinopoiskId: null, imdbId: null };
        document.querySelectorAll('a[href*="/help/"]').forEach(link => {
            try {
                const encoded = link.href.split('/help/')[1]?.replace(/\/$/, '');
                const decoded = encoded && decodeURIComponent(atob(encoded));
                if (!decoded) return;
                ids.kinopoiskId ||= decoded.match(/kinopoisk\.[^/]+\/(?:film|series)\/(\d+)/i)?.[1] || null;
                ids.imdbId ||= decoded.match(/imdb\.com\/title\/(tt\d+)/i)?.[1] || null;
            } catch (error) {
                // Игнорируем некорректные help-ссылки
            }
        });
        return ids;
    };

    const resolveKinopoiskId = async (imdbId, serial, signal) => {
        try {
            const url = EXTERNAL_IDS_URL + '?imdb_id=' + encodeURIComponent(imdbId) + '&serial=' + (serial ? 1 : 0);
            const response = await requestText(url, signal, { preferFetch: true });
            const json = JSON.parse(response.responseText);
            return json.kinopoisk_id ? String(json.kinopoisk_id) : null;
        } catch (error) {
            if (!signal?.aborted) console.debug('RezkaPlus: IMDb → Kinopoisk не удался', error);
            return null;
        }
    };

    const getOrigin = url => {
        try {
            return new URL(url).origin;
        } catch {
            return '';
        }
    };

    const isHtmlDocument = text => /^\s*(?:<!doctype|<html\b|<head\b|<body\b)/i.test(text || '');

    const isEntryHost = host => /^(?:kinopoisk\.film|kinokino\.red)$/i.test(host || '');

    const isIgnoredHintHost = host => /^(?:kinopoisk\.(?:ru|film)|imdb\.com|.*rezka\.[a-z]+)$/i.test(host || '');

    const extractMirrorsFromHtml = (html, baseOrigin) => {
        const svelteOrigins = [];
        const classicOrigins = [];
        const secondaryEntries = [];

        const pushUnique = (list, value) => {
            if (value && !list.includes(value)) list.push(value);
        };

        const apiOrRootJsRegex = /https?:\/\/([a-z0-9.-]+(?::\d+)?)\/(?:api\/(?:popular|players)|kinobox\.js)\b/gi;
        for (const match of html.matchAll(apiOrRootJsRegex)) {
            pushUnique(svelteOrigins, `https://${match[1]}`);
        }

        const scriptSrcRegex = /<script[^>]+src=["']([^"']*kinobox\.js(?:\?[^"']*)?)["']/gi;
        for (const match of html.matchAll(scriptSrcRegex)) {
            try {
                const resolved = new URL(match[1], baseOrigin);
                if (/\/kinobox\/kinobox\.js$/i.test(resolved.pathname)) {
                    pushUnique(classicOrigins, resolved.origin);
                } else if (/\/kinobox\.js$/i.test(resolved.pathname)) {
                    pushUnique(svelteOrigins, resolved.origin);
                }
            } catch {
                // Игнорируем некорректные src
            }
        }

        const classicUrlRegex = /https?:\/\/([a-z0-9.-]+(?::\d+)?)\/kinobox\/kinobox\.js\b/gi;
        for (const match of html.matchAll(classicUrlRegex)) {
            pushUnique(classicOrigins, `https://${match[1]}`);
        }

        const baseHost = baseOrigin ? new URL(baseOrigin).hostname : '';
        const domainHintRegex = /<(?:b|strong)\b[^>]*>\s*([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})\s*<\/(?:b|strong)>/gi;
        for (const match of html.matchAll(domainHintRegex)) {
            const host = match[1].toLowerCase();
            if (host === baseHost || isIgnoredHintHost(host)) continue;
            pushUnique(secondaryEntries, `https://${host}/`);
        }

        let redirectHint = null;
        const metaMatch = html.match(/<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=([^"'\s>]+)/i);
        if (metaMatch?.[1]) {
            redirectHint = metaMatch[1];
        } else {
            const jsRedirectMatch = html.match(/(?:window\.)?location(?:\.href)?\s*=\s*["'](https?:\/\/[^"']+)["']/i);
            if (jsRedirectMatch?.[1]) redirectHint = jsRedirectMatch[1];
        }

        return { svelteOrigins, classicOrigins, secondaryEntries, redirectHint };
    };

    const discoverFromEntry = async (entryUrl, filmId, signal) => {
        let res = await requestText(entryUrl, signal);
        let finalOrigin = getOrigin(unwrapProxyUrl(res.finalUrl)) || getOrigin(entryUrl);
        let extracted = extractMirrorsFromHtml(res.responseText, finalOrigin);

        if (!extracted.svelteOrigins.length && !extracted.classicOrigins.length && extracted.redirectHint) {
            try {
                const nextUrl = new URL(extracted.redirectHint, finalOrigin).toString();
                res = await requestText(nextUrl, signal);
                finalOrigin = getOrigin(unwrapProxyUrl(res.finalUrl)) || getOrigin(nextUrl);
                extracted = extractMirrorsFromHtml(res.responseText, finalOrigin);
            } catch (err) {
                if (signal?.aborted) throw err;
            }
        }

        const candidates = [];
        const addCandidate = (mode, origin) => {
            if (!origin) return;
            if (!candidates.some(c => c.mode === mode && c.origin === origin)) {
                candidates.push({ mode, origin });
            }
        };

        extracted.svelteOrigins.forEach(origin => addCandidate('svelte', origin));
        extracted.classicOrigins.forEach(origin => addCandidate('classic', origin));

        if (!extracted.svelteOrigins.length && finalOrigin && filmId) {
            try {
                const filmProbeUrl = new URL(`/film/${encodeURIComponent(filmId)}`, finalOrigin).toString();
                const filmRes = await requestText(filmProbeUrl, signal, {
                    acceptResponse: r => r.status === 404 && /kinobox/i.test(r.responseText)
                });
                const filmOrigin = getOrigin(unwrapProxyUrl(filmRes.finalUrl)) || finalOrigin;
                const filmExtracted = extractMirrorsFromHtml(filmRes.responseText, filmOrigin);
                filmExtracted.svelteOrigins.forEach(origin => addCandidate('svelte', origin));
                filmExtracted.classicOrigins.forEach(origin => addCandidate('classic', origin));
                filmExtracted.secondaryEntries.forEach(url => {
                    if (!extracted.secondaryEntries.includes(url)) extracted.secondaryEntries.push(url);
                });
            } catch (err) {
                if (signal?.aborted) throw err;
            }
        }

        if (finalOrigin) {
            try {
                const finalHost = new URL(finalOrigin).hostname;
                if (!isEntryHost(finalHost) && /(?:kinobox|flicksbar|popular-list)/i.test(res.responseText)) {
                    addCandidate('classic', finalOrigin);
                }
            } catch {
                // Игнорируем некорректный finalOrigin
            }
        }

        return {
            candidates,
            secondaryEntries: extracted.secondaryEntries
        };
    };

    const getMirrorPlan = async (filmId, signal) => {
        if (cachedMirrorPlan?.candidates?.length) return cachedMirrorPlan;

        let plan;
        let usedFallbackEntry = false;
        try {
            plan = await discoverFromEntry(MIRROR_ENTRY_URL, filmId, signal);
            if (!plan.candidates.length && !plan.secondaryEntries.length) {
                throw new Error('Зеркала на kinopoisk.film не найдены');
            }
        } catch (err) {
            if (signal?.aborted) throw err;
            usedFallbackEntry = true;
            console.debug('RezkaPlus: kinopoisk.film недоступен, пробуем резервный вход', err);
            plan = await discoverFromEntry(FALLBACK_ENTRY_URL, filmId, signal);
        }

        if (!usedFallbackEntry && !plan.secondaryEntries.includes(FALLBACK_ENTRY_URL) && plan.candidates.length) {
            plan.secondaryEntries.push(FALLBACK_ENTRY_URL);
        }
        cachedMirrorPlan = plan;
        return plan;
    };

    const getTextCached = async (url, signal, validator, label, options = {}) => {
        if (cachedAssets.has(url)) return cachedAssets.get(url);
        const res = await requestText(url, signal, options);
        if (!validator(res.responseText)) {
            throw new Error(`Некорректный ответ для ${label}`);
        }
        cachedAssets.set(url, res.responseText);
        return res.responseText;
    };

    const hasPlayablePlayers = data => Array.isArray(data) && data.some(item => Boolean(item?.iframeUrl));

    const fetchPlayersForMirror = async (mirror, id, signal) => {
        const endpoint = mirror.mode === 'classic' ? '/kinobox/index.php' : '/api/players';
        const apiUrl = `${mirror.origin}${endpoint}?kinopoisk=${encodeURIComponent(id)}`;

        for (let attempt = 0; attempt < MAX_ATTEMPTS && !signal.aborted; attempt++) {
            try {
                const res = await requestText(apiUrl, signal, { preferFetch: true });
                const json = JSON.parse(res.responseText);
                if (Array.isArray(json?.data)) {
                    return { json, hasPlayable: hasPlayablePlayers(json.data) };
                }
                throw new Error('Некорректный формат данных плееров');
            } catch (err) {
                if (signal.aborted) throw err;
                console.debug(`RezkaPlus (${mirror.origin}): попытка ${attempt + 1} не удалась`, err);
            }

            if (attempt < MAX_ATTEMPTS - 1 && !signal.aborted) {
                await sleep(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)], signal);
            }
        }
        throw new Error(`Не удалось получить плееры с ${mirror.origin}`);
    };

    const loadFromMirror = async (mirror, id, signal) => {
        const mirrorController = new AbortController();
        const onParentAbort = () => mirrorController.abort();
        signal?.addEventListener('abort', onParentAbort, { once: true });
        if (signal?.aborted) mirrorController.abort();

        try {
            const localSignal = mirrorController.signal;
            const isClassic = mirror.mode === 'classic';
            const jsUrl = `${mirror.origin}${isClassic ? '/kinobox/kinobox.js' : '/kinobox.js'}`;
            const tasks = [
                getTextCached(
                    jsUrl,
                    localSignal,
                    text => !isHtmlDocument(text) && /kinobox/i.test(text),
                    'kinobox.js',
                    { preferFetch: !isClassic }
                ),
                fetchPlayersForMirror(mirror, id, localSignal)
            ];

            if (isClassic) {
                const cssUrl = `${mirror.origin}/kinobox/kinobox.css`;
                tasks.push(
                    getTextCached(cssUrl, localSignal, text => !isHtmlDocument(text) && /\.kinobox/i.test(text), 'kinobox.css')
                );
            }

            const [kinoboxCode, playersResult, kinoboxCss = ''] = await Promise.all(tasks);
            if (!playersResult.hasPlayable) {
                return { mirror, empty: true };
            }
            return {
                mirror,
                empty: false,
                kinoboxCode,
                kinoboxCss,
                playersPayload: playersResult.json
            };
        } finally {
            mirrorController.abort();
            signal?.removeEventListener('abort', onParentAbort);
        }
    };

    const safeScriptBody = code => code.replace(/<\/script/gi, '<\\/script');

    const safeStyleBody = css => css.replace(/<\/style/gi, '<\\/style');

    const safeJsonLiteral = data => JSON.stringify(data).replace(/</g, '\\u003c');

    const buildFetchInterceptorScript = (targetApiUrl, matchSubstring, playersPayload) => {
        const proxyBase = getProxyBase();
        return `
    (function() {
      const PROXY_URL = ${safeJsonLiteral(proxyBase)};
      const TARGET_API = ${safeJsonLiteral(targetApiUrl)};
      const MATCH_PATH = ${safeJsonLiteral(matchSubstring)};
      let preloaded = ${safeJsonLiteral(playersPayload)};
      const applyProxy = function(url) {
        if (!PROXY_URL) return url;
        return PROXY_URL.endsWith('=') ? PROXY_URL + encodeURIComponent(url) : PROXY_URL + url;
      };
      const origFetch = window.fetch.bind(window);
      window.fetch = function(url, options) {
        const raw = typeof url === 'string' ? url : (url && url.url ? url.url : String(url));
        if (raw.includes(MATCH_PATH)) {
          if (preloaded) {
            const data = preloaded;
            preloaded = null;
            return Promise.resolve(new Response(JSON.stringify(data), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            }));
          }
          const search = raw.includes('?') ? raw.slice(raw.indexOf('?')) : '';
          return origFetch(applyProxy(TARGET_API + search), options);
        }
        return origFetch(url, options);
      };
    })();`;
    };

    const buildKinoboxStandardShell = (id, origin, kinoboxCode, playersPayload) => {
        const apiUrl = `${origin}/api/players`;
        return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 100%;
      height: 100%;
      background: #000;
      color: #fff;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
      overflow: hidden;
    }
    .kinobox {
      position: relative;
      width: 100%;
      height: 100%;
      background: #000;
    }
    /* Стилизация кнопки вызова меню Kinobox, чтобы она идеально гармонировала */
    .kinobox_menu_button {
      box-shadow: 0 4px 15px rgba(0,0,0,0.6) !important;
    }
  </style>
</head>
<body>
  <div class="kinobox"></div>

  <script>${buildFetchInterceptorScript(apiUrl, '/api/players', playersPayload)}
  <\/script>

  <script>
    ${safeScriptBody(kinoboxCode)}
  <\/script>

  <script>
    (function() {
      if (typeof window.kinobox === 'function') {
        window.kinobox('.kinobox', {
          baseUrl: ${safeJsonLiteral(origin + '/')},
          search: { kinopoisk: ${safeJsonLiteral(String(id))} },
          menu: {
            enable: true,
            theme: 'kbt_list', // Стандартный селектор с .film (выезжающее меню со списком источников)
            format: '{N} :: {T}'
          }
        });
      }
    })();
  <\/script>
</body>
</html>`;
    };

    const buildKinoboxClassicShell = (id, origin, kinoboxCode, kinoboxCss, playersPayload) => {
        const apiUrl = `${origin}/kinobox/index.php`;
        const patchedCode = kinoboxCode.replace(/\b(?:window\.)?location\.origin\b/g, safeJsonLiteral(origin + '/'));
        const safeId = String(id).replace(/"/g, '&quot;');
        return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 100%;
      height: 100%;
      background: #000;
      color: #fff;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
      overflow: hidden;
    }
    ${safeStyleBody(kinoboxCss)}
    .kinobox {
      position: relative;
      width: 100%;
      height: 100%;
      background: #000;
    }
  </style>
</head>
<body>
  <div class="kinobox" data-kinopoisk="${safeId}" data-menu="list" data-format="{N} :: {S} ({T})"></div>

  <script>${buildFetchInterceptorScript(apiUrl, '/kinobox/index.php', playersPayload)}
  <\/script>

  <script>
    ${safeScriptBody(patchedCode)}
  <\/script>
</body>
</html>`;
    };

    const buildPlayerShell = (id, loaded) => {
        if (loaded.mirror.mode === 'classic') {
            return buildKinoboxClassicShell(
                id,
                loaded.mirror.origin,
                loaded.kinoboxCode,
                loaded.kinoboxCss,
                loaded.playersPayload
            );
        }
        return buildKinoboxStandardShell(
            id,
            loaded.mirror.origin,
            loaded.kinoboxCode,
            loaded.playersPayload
        );
    };

    const injectPlayer = () => {
        if (document.getElementById('frkp-embedded')) return;

        const { kinopoiskId: directId, imdbId } = getPageIds();
        if (!directId && !imdbId) return;

        const player = document.querySelector('.b-player') ||
            document.querySelector('#main-player') ||
            document.querySelector('[data-player]') ||
            document.querySelector('.video-player');
        if (!player) return;

        const container = document.createElement('div');
        container.id = 'frkp-embedded';
        container.style.cssText = 'width:100%;margin:20px 0;border-radius:4px;overflow:hidden;box-shadow:0 2px 20px rgba(0,0,0,0.3)';

        const header = document.createElement('div');
        header.style.cssText = 'padding:8px 15px;background:linear-gradient(90deg,#ff00c8,#8a6bff,#4da3ff,#14c8d4);color:#fff;font-weight:800;font-size:14px;letter-spacing:0.5px;text-transform:uppercase;display:flex;align-items:center;justify-content:space-between';
        header.innerHTML = 'HDREZKA PLUS <span style="display:flex;align-items:center;gap:10px"><span id="frkp-status" style="font-weight:600;font-size:12px"></span><span id="frkp-reload" style="cursor:pointer;font-size:18px;line-height:1;user-select:none" title="Загрузить заново">↻</span></span>';

        const iframe = document.createElement('iframe');
        iframe.id = 'frkp-frame';
        iframe.style.cssText = 'width:100%;height:560px;border:none;display:block;background:#000';
        iframe.allowFullscreen = true;
        iframe.setAttribute('allow', 'autoplay; fullscreen; encrypted-media; picture-in-picture *');

        container.append(header, iframe);
        player.parentNode.insertBefore(container, player.nextSibling);

        const updateIframeHeight = () => {
            const w = iframe.clientWidth || container.clientWidth;
            if (w) {
                iframe.style.height = Math.round(w * 9 / 16) + 'px';
            }
        };
        updateIframeHeight();
        window.addEventListener('resize', updateIframeHeight, { passive: true });
        if (typeof ResizeObserver === 'function') {
            new ResizeObserver(updateIframeHeight).observe(container);
        }

        const statusEl = header.querySelector('#frkp-status');
        const reloadIcon = header.querySelector('#frkp-reload');
        let loadController = null;
        let loadNumber = 0;
        let statusTimer = null;

        const setStatus = text => {
            clearTimeout(statusTimer);
            statusEl.style.animation = '';
            statusEl.textContent = text;
        };

        const flashOK = () => {
            setStatus('С КАЙФОМ!');
            statusEl.style.animation = 'frkp-fadeout 2s ease forwards';
            statusTimer = setTimeout(() => {
                if (statusEl.textContent === 'С КАЙФОМ!') statusEl.textContent = '';
                statusEl.style.animation = '';
            }, 2000);
        };

        const loadWithMirrorFallback = async (id, signal) => {
            const hadCachedPlan = Boolean(cachedMirrorPlan?.candidates?.length);
            if (!hadCachedPlan) {
                setStatus('Поиск зеркала Kinobox...');
            }

            const plan = await getMirrorPlan(id, signal);
            const triedKeys = new Set();
            let sawEmptyPlayers = false;
            let lastError = null;

            const tryCandidates = async candidates => {
                for (const mirror of candidates) {
                    if (signal.aborted) throw createAbortError();
                    const key = `${mirror.mode}:${mirror.origin}`;
                    if (triedKeys.has(key)) continue;
                    triedKeys.add(key);

                    setStatus('Загрузка Kinobox...');
                    try {
                        const result = await loadFromMirror(mirror, id, signal);
                        if (result.empty) {
                            sawEmptyPlayers = true;
                            continue;
                        }
                        return result;
                    } catch (err) {
                        if (signal.aborted) throw err;
                        lastError = err;
                        console.debug(`RezkaPlus: зеркало ${mirror.origin} (${mirror.mode}) не сработало`, err);
                    }
                }
                return null;
            };

            let loaded = await tryCandidates(plan.candidates);
            if (loaded) return { loaded, sawEmptyPlayers };

            for (const entryUrl of plan.secondaryEntries) {
                if (signal.aborted) throw createAbortError();
                try {
                    const extra = await discoverFromEntry(entryUrl, id, signal);
                    extra.candidates.forEach(c => {
                        if (!plan.candidates.some(p => p.mode === c.mode && p.origin === c.origin)) {
                            plan.candidates.push(c);
                        }
                    });
                    loaded = await tryCandidates(extra.candidates);
                    if (loaded) return { loaded, sawEmptyPlayers };
                } catch (err) {
                    if (signal.aborted) throw err;
                    lastError = err;
                    console.debug(`RezkaPlus: резервное зеркало ${entryUrl} не сработало`, err);
                }
            }

            if (!sawEmptyPlayers && lastError) {
                cachedMirrorPlan = null;
                throw lastError;
            }
            return { loaded: null, sawEmptyPlayers };
        };

        const load = async () => {
            const currentLoad = ++loadNumber;
            loadController?.abort();
            loadController = new AbortController();
            const signal = loadController.signal;

            iframe.srcdoc = '';
            iframe.style.display = 'none';
            reloadIcon.style.animation = 'frkp-spin 0.6s linear infinite';

            const isSeries = /\/series\//i.test(location.pathname);
            let id = directId;
            if (!id) {
                setStatus('Поиск Kinopoisk ID по IMDb...');
                id = await resolveKinopoiskId(imdbId, isSeries, signal);
            }

            if (currentLoad !== loadNumber) return;
            if (!id) {
                reloadIcon.style.animation = '';
                setStatus('Ошибка: Kinopoisk ID не найден');
                return;
            }

            try {
                const { loaded } = await loadWithMirrorFallback(id, signal);
                if (currentLoad !== loadNumber) return;

                reloadIcon.style.animation = '';
                if (!loaded) {
                    setStatus('Ошибка: нет плееров');
                    return;
                }

                iframe.srcdoc = buildPlayerShell(id, loaded);
                iframe.style.display = 'block';
                flashOK();
            } catch (err) {
                if (currentLoad !== loadNumber || err?.name === 'AbortError') return;
                reloadIcon.style.animation = '';
                cachedMirrorPlan = null;
                console.debug('RezkaPlus error:', err);
                setStatus('Ошибка загрузки плеера');
            }
        };

        reloadIcon.addEventListener('click', load);
        load();
    };

    const run = () => {
        cleanAndStretch();
        injectPlayer();
    };

    const start = () => {
        injectStyle();
        run();
        let observerTimer;
        const observer = new MutationObserver(() => {
            clearTimeout(observerTimer);
            observerTimer = setTimeout(run, OBSERVER_DELAY_MS);
        });
        observer.observe(document.body, { childList: true, subtree: true });
    };

    if (document.body) {
        start();
    } else {
        document.addEventListener('DOMContentLoaded', start, { once: true });
    }
})();
