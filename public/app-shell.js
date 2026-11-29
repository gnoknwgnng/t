/*
 * Shared sidebar and helpers for PostCraft's signed-in pages.
 *
 * A page includes <aside id="appSidebar" class="bf-side"></aside> and sets
 * <body data-page="home|create|publish|community|insights">. Calling
 * AppShell.start() draws the sidebar, checks the session (sending signed-out
 * visitors to the sign-in page) and resolves with the signed-in user.
 * The publishing page has its own session handling, so it calls
 * AppShell.renderSidebar() only.
 */
(function () {
    'use strict';

    const NAV = [
        { key: 'home', label: 'Home', href: '/home.html' },
        { key: 'create', label: 'Create', href: '/create.html' }
    ];
    const CHANNEL_NAV = [
        { key: 'publish', label: 'Publish', href: '/publisher.html' },
        { key: 'community', label: 'Community', href: '/community.html' },
        { key: 'insights', label: 'Insights', href: '/insights.html' }
    ];

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function composerUrl(topic) {
        const params = new URLSearchParams({ compose: '1' });
        if (topic) params.set('topic', String(topic).slice(0, 300));
        return '/publisher.html?' + params.toString();
    }

    function link(item, current, extraClass) {
        const active = item.key === current ? ' aria-current="page"' : '';
        return '<a href="' + item.href + '"' + active + (extraClass ? ' class="' + extraClass + '"' : '') + '>' + escapeHtml(item.label) + '</a>';
    }

    function renderSidebar(user) {
        const side = document.getElementById('appSidebar');
        if (!side) return;
        const current = document.body.dataset.page || '';
        side.setAttribute('aria-label', 'Main');
        side.innerHTML =
            '<a class="bf-brand" href="/home.html"><img src="/logo.png" alt=""><span>PostCraft AI</span></a>' +
            '<a class="bf-new" href="' + composerUrl('') + '">+ New post</a>' +
            '<nav class="bf-nav">' + NAV.map(function (item) { return link(item, current); }).join('') + '</nav>' +
            '<div class="bf-side-label">Channels</div>' +
            '<div class="bf-channel-item"><span class="bf-dot" aria-hidden="true"></span> LinkedIn</div>' +
            '<nav class="bf-nav">' + CHANNEL_NAV.map(function (item) { return link(item, current, 'bf-sub'); }).join('') + '</nav>' +
            '<div class="bf-side-foot">' +
                '<nav class="bf-nav"><a href="/publisher.html#connections">Connections &amp; settings</a></nav>' +
                (user && (user.displayName || user.email)
                    ? '<div class="bf-user" title="' + escapeHtml(user.email || '') + '">' + escapeHtml(user.displayName || user.email) + '</div>'
                    : '') +
            '</div>';
    }

    async function getJson(url, options) {
        const response = await fetch(url, options);
        let data = {};
        try { data = await response.json(); } catch (error) { data = {}; }
        if (response.status === 401) {
            window.location.href = '/auth.html?next=' + encodeURIComponent(window.location.pathname);
            throw new Error('Sign in required.');
        }
        if (!response.ok || data.success === false) {
            throw new Error(data.error || ('Request failed (' + response.status + ').'));
        }
        return data;
    }

    async function start() {
        renderSidebar(null);
        let user = null;
        try {
            const response = await fetch('/auth/session');
            if (response.ok) {
                const data = await response.json();
                user = data.success ? data.user : null;
            }
        } catch (error) {
            user = null;
        }
        if (!user) {
            window.location.href = '/auth.html?next=' + encodeURIComponent(window.location.pathname);
            return new Promise(function () {});
        }
        renderSidebar(user);
        return user;
    }

    // Posts that need a LinkedIn link: "urn:li:share:123" -> feed URL.
    function linkedInPostUrl(item) {
        const urn = item && item.providerId;
        return urn ? 'https://www.linkedin.com/feed/update/' + encodeURIComponent(urn) + '/' : '';
    }

    function firstLine(text, max) {
        const line = String(text || '').split('\n').map(function (part) { return part.trim(); }).find(Boolean) || '';
        return line.length > (max || 120) ? line.slice(0, (max || 120) - 1) + '…' : line;
    }

    window.AppShell = {
        start: start,
        renderSidebar: renderSidebar,
        getJson: getJson,
        escapeHtml: escapeHtml,
        composerUrl: composerUrl,
        linkedInPostUrl: linkedInPostUrl,
        firstLine: firstLine
    };
})();
