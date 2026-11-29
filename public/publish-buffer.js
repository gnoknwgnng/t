/*
 * Buffer-style Publish page for PostCraft (LinkedIn only).
 *
 * Adds to publisher.html:
 *   - Posting times (per weekday), time zone and posting goal, edited in
 *     "Manage posting times" and saved with PUT /publishing/settings.
 *   - The Queue list built from those times: every upcoming slot shows its
 *     post, or "+ New" to write one for that time.
 *   - Drafts, Sent and Approvals as full post cards.
 *   - Week view on the calendar, a tags filter, and the composer's
 *     scheduling choices: Next available, Prioritize, Now, Set date and time,
 *     plus Save draft, Create another and a LinkedIn preview.
 *
 * It relies on globals from the page's main script: currentQueue, activeTab,
 * viewMode, TAB_MATCH, escapeHtml, formatQueueType, queueStatusClass,
 * openQueueDay, openQueueEditor, publishNow, deleteQueueItem,
 * refreshOverview, openComposer, closeComposer, notifyError, notifySuccess,
 * isSignedIn, composerImage, clearComposerImage and updateComposerCount.
 */
(function () {
    'use strict';

    const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const MINUTE = 60 * 1000;
    const DAY = 24 * 60 * MINUTE;

    const PB = {};
    let settings = {
        timeZone: 'Asia/Kolkata', goal: null, daysOff: [],
        slots: { 0: [], 1: [], 2: ['09:00'], 3: ['09:00'], 4: ['09:00'], 5: [], 6: [] }
    };
    let showSlots = true;
    let calendarRange = 'month';
    let weekStart = null;          // { y, m, d } in the channel's time zone
    let tagFilter = '';
    let listDay = null;            // the day shown in List view, { y, m, d }

    // ------------------------------------------------------------------
    // Time zone helpers: everything on this page follows the channel's
    // time zone, like the scheduler it is modelled on.
    // ------------------------------------------------------------------
    function tzParts(time, timeZone) {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short'
        }).formatToParts(new Date(time));
        const get = (type) => (parts.find((part) => part.type === type) || {}).value;
        return {
            y: Number(get('year')), m: Number(get('month')), d: Number(get('day')),
            hh: Number(get('hour')) % 24, mm: Number(get('minute')), ss: Number(get('second')),
            weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'))
        };
    }

    function tzOffset(time, timeZone) {
        const p = tzParts(time, timeZone);
        return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - Math.floor(time / 1000) * 1000;
    }

    function zonedToUtc(y, m, d, hh, mm, timeZone) {
        const guess = Date.UTC(y, m - 1, d, hh, mm);
        let time = guess - tzOffset(guess, timeZone);
        const second = guess - tzOffset(time, timeZone);
        if (second !== time) time = second;
        return new Date(time);
    }

    function addDays(day, count) {
        const date = new Date(Date.UTC(day.y, day.m - 1, day.d + count));
        return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
    }

    function weekdayOf(day) {
        return new Date(Date.UTC(day.y, day.m - 1, day.d)).getUTCDay();
    }

    function todayInTz() {
        const p = tzParts(Date.now(), settings.timeZone);
        return { y: p.y, m: p.m, d: p.d };
    }

    function dayKey(time) {
        const p = tzParts(time, settings.timeZone);
        return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
    }

    function fmtTime(time) {
        return new Date(time).toLocaleTimeString(undefined, { timeZone: settings.timeZone, hour: 'numeric', minute: '2-digit' });
    }

    function fmtDay(time) {
        const key = dayKey(time);
        const today = todayInTz();
        const todayKey = `${today.y}-${String(today.m).padStart(2, '0')}-${String(today.d).padStart(2, '0')}`;
        const tomorrow = addDays(today, 1);
        const tomorrowKey = `${tomorrow.y}-${String(tomorrow.m).padStart(2, '0')}-${String(tomorrow.d).padStart(2, '0')}`;
        const name = new Date(time).toLocaleDateString(undefined, { timeZone: settings.timeZone, weekday: 'long' });
        const date = new Date(time).toLocaleDateString(undefined, { timeZone: settings.timeZone, month: 'long', day: 'numeric' });
        if (key === todayKey) return `<b>Today</b>, ${escapeHtml(date)}`;
        if (key === tomorrowKey) return `<b>Tomorrow</b>, ${escapeHtml(date)}`;
        return `<b>${escapeHtml(name)}</b>, ${escapeHtml(date)}`;
    }

    function cityOf(timeZone) {
        return String(timeZone || '').split('/').pop().replace(/_/g, ' ');
    }

    // ------------------------------------------------------------------
    // Slots and the queue
    // ------------------------------------------------------------------
    function upcomingSlots(days) {
        const out = [];
        const now = Date.now();
        const start = todayInTz();
        for (let index = 0; index < days; index += 1) {
            const day = addDays(start, index);
            const weekday = weekdayOf(day);
            if ((settings.daysOff || []).includes(weekday)) continue;
            (settings.slots[weekday] || []).forEach((time) => {
                const [hh, mm] = time.split(':').map(Number);
                const at = zonedToUtc(day.y, day.m, day.d, hh, mm, settings.timeZone);
                if (at.getTime() > now) out.push(at.getTime());
            });
        }
        return out.sort((a, b) => a - b);
    }

    function isDraft(item) {
        return Boolean(item.metadata && item.metadata.isDraft);
    }

    function upcomingPosts() {
        return currentQueue.filter((item) => !isDraft(item) &&
            ['scheduled', 'pending_confirmation', 'publishing'].includes(item.status));
    }

    function sameMinute(a, b) {
        return Math.abs(a - b) < MINUTE;
    }

    function postAt(time) {
        return upcomingPosts().find((item) => sameMinute(new Date(item.scheduledFor).getTime(), time));
    }

    PB.nextAvailableSlot = function () {
        return upcomingSlots(60).find((time) => !postAt(time)) || null;
    };

    // "Prioritize": the new post takes the very next slot; the post that was
    // there moves to the following slot, and so on until a free slot.
    function planPrioritize() {
        // Only ordinary queued posts are moved; a slot held by a post that is
        // waiting on Telegram or publishing is skipped.
        const slots = upcomingSlots(60).filter((time) => {
            const occupant = postAt(time);
            return !occupant || occupant.status === 'scheduled';
        });
        if (!slots.length) return null;
        const moves = [];
        let carry = null; // the post being pushed along
        for (let index = 0; index < slots.length; index += 1) {
            const occupant = postAt(slots[index]);
            if (index > 0 && carry) moves.push({ id: carry.id, to: slots[index] });
            if (!occupant || (carry && occupant.id === carry.id)) break;
            carry = occupant;
        }
        return { when: slots[0], moves };
    }

    // ------------------------------------------------------------------
    // Tags
    // ------------------------------------------------------------------
    function tagsOf(item) {
        return Array.isArray(item.metadata && item.metadata.tags) ? item.metadata.tags : [];
    }

    PB.matchesTag = function (item) {
        return !tagFilter || tagsOf(item).includes(tagFilter);
    };

    function renderTagFilter() {
        const select = document.getElementById('pbTagFilter');
        if (!select) return;
        const all = [...new Set(currentQueue.flatMap(tagsOf))].sort((a, b) => a.localeCompare(b));
        select.innerHTML = '<option value="">All tags</option>' +
            all.map((tag) => `<option value="${escapeHtml(tag)}"${tag === tagFilter ? ' selected' : ''}>#${escapeHtml(tag)}</option>`).join('');
        if (tagFilter && !all.includes(tagFilter)) tagFilter = '';
    }

    function tagChips(item) {
        const tags = tagsOf(item);
        return tags.length
            ? `<div class="pb-tags">${tags.map((tag) => `<span class="pb-tag">#${escapeHtml(tag)}</span>`).join('')}</div>`
            : '';
    }

    // ------------------------------------------------------------------
    // Cards
    // ------------------------------------------------------------------
    function imageHtml(item) {
        return item.metadata && item.metadata.image && item.metadata.image.hasImage
            ? `<img class="pb-image" src="/publishing/queue/${encodeURIComponent(item.id)}/image" alt="${escapeHtml(item.metadata.image.alt || '')}" loading="lazy">`
            : '';
    }

    function postText(item) {
        const text = String(item.content || '');
        if (!text || text.includes('Scheduled news post')) {
            return '<div class="pb-text pb-muted">AI slot: when it is due, PostCraft picks fresh stories and sends you drafts on Telegram.</div>';
        }
        return `<div class="pb-text" data-clamp>${escapeHtml(text).replace(/\n/g, '<br>')}</div>
            <button type="button" class="pb-more" data-more hidden>see more</button>`;
    }

    function statusChip(item) {
        if (isDraft(item)) return '<span class="pb-chip">Draft</span>';
        if (item.status === 'pending_confirmation') return '<span class="pb-chip warn">Waiting for your pick</span>';
        if (item.status === 'publishing') return '<span class="pb-chip">Publishing…</span>';
        if (item.status === 'published') return '<span class="pb-chip good">Published</span>';
        if (item.status === 'failed') return '<span class="pb-chip bad">Failed</span>';
        return '';
    }

    function cardHead(item) {
        return `<div class="pb-card-head">
            <span class="pb-avatar" aria-hidden="true">in</span>
            <span class="pb-author">LinkedIn</span>
            <span class="pb-type">${escapeHtml(formatQueueType(item))}</span>
            ${statusChip(item)}
        </div>`;
    }

    function queueCard(item) {
        const id = escapeHtml(item.id);
        const error = item.status === 'failed' && item.error && !isDraft(item)
            ? `<div class="pb-error">${escapeHtml(item.error)}</div>` : '';
        return `<div class="pb-card">
            ${cardHead(item)}
            ${postText(item)}
            ${imageHtml(item)}
            ${tagChips(item)}
            ${error}
            <div class="pb-card-foot">
                <button type="button" class="pb-btn" onclick="openQueueEditor('${id}')">Edit</button>
                <button type="button" class="pb-btn" onclick="deleteQueueItem('${id}', this)">Delete</button>
                <span class="pb-spacer"></span>
                <button type="button" class="pb-btn" onclick="openQueueDay('${escapeHtml(window.queueItemDayKey ? queueItemDayKey(item) : '')}')">Details</button>
                <button type="button" class="pb-btn primary" onclick="publishNow('${id}', this)">Share now</button>
            </div>
        </div>`;
    }

    function metricCell(label, value) {
        const shown = value === null || value === undefined || value === '' ? '–' : escapeHtml(String(value));
        return `<div class="pb-metric"><span>${label}</span><b>${shown}</b></div>`;
    }

    function sentCard(item) {
        const metrics = (item.metadata && item.metadata.metrics) || {};
        const impressions = Number(metrics.impressions) || 0;
        const engagement = ['reactions', 'comments', 'saves', 'reposts'].reduce((sum, key) => sum + (Number(metrics[key]) || 0), 0);
        const rate = impressions ? `${((engagement / impressions) * 100).toFixed(1)}%` : null;
        const url = item.providerId ? `https://www.linkedin.com/feed/update/${encodeURIComponent(item.providerId)}/` : '';
        const id = escapeHtml(item.id);
        return `<div class="pb-card">
            ${cardHead(item)}
            ${postText(item)}
            ${imageHtml(item)}
            ${tagChips(item)}
            <div class="pb-metrics">
                ${metricCell('Reactions', metrics.reactions)}
                ${metricCell('Comments', metrics.comments)}
                ${metricCell('Eng. rate', rate)}
                ${metricCell('Impressions', metrics.impressions)}
            </div>
            <div class="pb-card-foot">
                <span class="pb-muted">Published via LinkedIn</span>
                <span class="pb-spacer"></span>
                ${url ? `<a class="pb-btn" href="${escapeHtml(url)}" target="_blank" rel="noopener">Go to post ↗</a>` : ''}
                <div class="pb-menu">
                    <button type="button" class="pb-btn" data-menu aria-label="More actions">⋯</button>
                    <div class="pb-menu-list" hidden>
                        <button type="button" onclick="PB.duplicate('${id}')">Duplicate post</button>
                        ${url ? `<button type="button" onclick="PB.copyLink('${escapeHtml(url)}')">Copy link</button>` : ''}
                        <a href="/insights.html">Add results</a>
                    </div>
                </div>
            </div>
        </div>`;
    }

    function draftCard(item) {
        const id = escapeHtml(item.id);
        return `<div class="pb-card">
            ${cardHead(item)}
            ${postText(item)}
            ${imageHtml(item)}
            ${tagChips(item)}
            <div class="pb-card-foot">
                <button type="button" class="pb-btn" onclick="openQueueEditor('${id}')">Edit</button>
                <button type="button" class="pb-btn" onclick="deleteQueueItem('${id}', this)">Delete</button>
                <span class="pb-spacer"></span>
                <button type="button" class="pb-btn primary" onclick="PB.addDraftToQueue('${id}', this)">Add to queue</button>
            </div>
        </div>`;
    }

    // ------------------------------------------------------------------
    // List view
    // ------------------------------------------------------------------
    function emptyState(message, extra) {
        return `<div class="bf-empty"><p>${escapeHtml(message)}</p><div class="bf-empty-actions">
            <button type="button" class="bf-empty-btn primary" onclick="openComposer()">+ New post</button>${extra || ''}
        </div></div>`;
    }

    function groupByDay(entries) {
        const groups = [];
        entries.forEach((entry) => {
            const key = dayKey(entry.at);
            let group = groups.find((existing) => existing.key === key);
            if (!group) {
                group = { key, at: entry.at, entries: [] };
                groups.push(group);
            }
            group.entries.push(entry);
        });
        return groups;
    }

    // ------------------------------------------------------------------
    // List view, Queue tab: one whole day, hour by hour (12 AM to 11 PM).
    // Posts sit in their hour; free posting times and free future hours
    // offer "+ New". Arrows, Today and the date picker change the day.
    // ------------------------------------------------------------------
    function keyOf(day) {
        return `${day.y}-${String(day.m).padStart(2, '0')}-${String(day.d).padStart(2, '0')}`;
    }

    function slotsForDay(day) {
        if ((settings.daysOff || []).includes(weekdayOf(day))) return [];
        return (settings.slots[weekdayOf(day)] || []).map((time) => {
            const [hh, mm] = time.split(':').map(Number);
            return zonedToUtc(day.y, day.m, day.d, hh, mm, settings.timeZone).getTime();
        });
    }

    PB.showDay = function (key) {
        const [y, m, d] = String(key).split('-').map(Number);
        if (!y || !m || !d) return;
        listDay = { y, m, d };
        if (viewMode !== 'list') setView('list');
        if (activeTab !== 'queue') setTab('queue');
        else renderQueueCalendar();
    };

    function moveDay(direction) {
        listDay = direction === 0 ? todayInTz() : addDays(listDay || todayInTz(), direction);
        renderQueueCalendar();
    }

    function renderDayView(container) {
        if (!listDay) listDay = todayInTz();
        const key = keyOf(listDay);
        const label = document.getElementById('calMonthLabel');
        if (label) {
            label.textContent = new Date(Date.UTC(listDay.y, listDay.m - 1, listDay.d, 12))
                .toLocaleDateString(undefined, { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
        }
        const picker = document.getElementById('pbDayPicker');
        if (picker) picker.value = key;

        const now = Date.now();
        const items = currentQueue
            .filter((item) => !isDraft(item) && PB.matchesTag(item))
            .filter((item) => dayKey(new Date(item.scheduledFor).getTime()) === key)
            .sort((a, b) => new Date(a.scheduledFor) - new Date(b.scheduledFor));
        const slots = showSlots ? slotsForDay(listDay) : [];

        let html = '';
        for (let hour = 0; hour < 24; hour += 1) {
            const start = zonedToUtc(listDay.y, listDay.m, listDay.d, hour, 0, settings.timeZone).getTime();
            const end = start + 60 * MINUTE;
            const posts = items.filter((item) => {
                const time = new Date(item.scheduledFor).getTime();
                return time >= start && time < end;
            });
            const freeSlots = slots.filter((time) => time >= start && time < end && time > now &&
                !posts.some((item) => sameMinute(new Date(item.scheduledFor).getTime(), time)));

            const entries = [
                ...posts.map((item) => ({ at: new Date(item.scheduledFor).getTime(), item })),
                ...freeSlots.map((time) => ({ at: time, slot: true }))
            ].sort((a, b) => a.at - b.at);

            let body = entries.map((entry) => entry.slot
                ? `<button type="button" class="pb-slot" onclick="PB.newAt(${entry.at})">
                        <span class="pb-avatar small" aria-hidden="true">in</span>
                        <span>${escapeHtml(fmtTime(entry.at))}</span><span class="pb-muted">Posting time</span> + New
                   </button>`
                : `<div class="pb-hour-post">
                        <div class="pb-hour-time">${escapeHtml(fmtTime(entry.at))}${slots.some((time) => sameMinute(time, entry.at)) ? '' : ' <small>Custom</small>'}</div>
                        ${entry.item.status === 'published' ? sentCard(entry.item) : queueCard(entry.item)}
                   </div>`).join('');

            if (!body) {
                body = end > now
                    ? `<button type="button" class="pb-hour-new" onclick="PB.newAt(${Math.max(start, now + 5 * MINUTE)})">+ New</button>`
                    : '<span class="pb-hour-empty"></span>';
            }
            const hourLabel = new Date(Date.UTC(2020, 0, 1, hour)).toLocaleTimeString(undefined, { timeZone: 'UTC', hour: 'numeric' });
            const isNow = now >= start && now < end;
            html += `<div class="pb-hour${isNow ? ' is-now' : ''}${end <= now ? ' is-past' : ''}" data-hour="${hour}">
                <div class="pb-hour-label">${escapeHtml(hourLabel)}</div>
                <div class="pb-hour-body">${body}</div>
            </div>`;
        }

        const summary = document.getElementById('calSummary');
        if (summary) {
            summary.textContent = items.length
                ? `${items.length} post${items.length === 1 ? '' : 's'} on this day.`
                : 'No posts on this day. Pick an hour to add one.';
        }
        container.innerHTML = `<div class="pb-dayview">${html}</div>`;

        // Bring the first post, the current hour, or 8 AM into view.
        const target = container.querySelector('.pb-hour-post') ||
            container.querySelector('.pb-hour.is-now') ||
            container.querySelector('[data-hour="8"]');
        const scroller = container.querySelector('.pb-dayview');
        if (target && scroller) scroller.scrollTop = Math.max(0, target.closest('.pb-hour').offsetTop - scroller.offsetTop - 8);
    }

    function renderCardsByDay(container, items, cardFn, newestFirst) {
        const sorted = [...items].sort((a, b) => {
            const ta = new Date(a.publishedAt || a.scheduledFor).getTime();
            const tb = new Date(b.publishedAt || b.scheduledFor).getTime();
            return newestFirst ? tb - ta : ta - tb;
        });
        const entries = sorted.map((item) => ({ at: new Date(item.publishedAt || item.scheduledFor).getTime(), item }));
        container.innerHTML = groupByDay(entries).map((group) => `
            <div class="pb-day">
                <h3 class="pb-day-head">${fmtDay(group.at)}</h3>
                ${group.entries.map((entry) => `<div class="pb-row">
                    <div class="pb-time">${escapeHtml(fmtTime(entry.at))}</div>
                    ${cardFn(entry.item)}
                </div>`).join('')}
            </div>`).join('');
    }

    PB.renderList = function (container) {
        container.classList.add('is-list');
        renderTagFilter();
        const sentCount = currentQueue.filter(TAB_MATCH.sent).length;
        const seeSent = sentCount
            ? `<button type="button" class="bf-empty-btn" onclick="setTab('sent')">See sent posts (${sentCount})</button>` : '';

        // The day arrows and date picker belong to the day view only.
        const dayNav = activeTab === 'queue';
        document.querySelector('.cal-nav')?.classList.toggle('is-hidden', !dayNav);
        document.getElementById('pbDayPicker')?.classList.toggle('is-hidden', !dayNav);
        if (!dayNav) {
            const summary = document.getElementById('calSummary');
            if (summary) summary.textContent = '';
        }

        if (activeTab === 'queue') {
            renderDayView(container);
        } else if (activeTab === 'drafts') {
            const drafts = currentQueue.filter(isDraft).filter(PB.matchesTag);
            if (!drafts.length) {
                container.innerHTML = emptyState('No drafts. Use "Save draft" in the composer to keep a post without a time.', seeSent);
            } else {
                container.innerHTML = `<div class="pb-list">${drafts
                    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
                    .map((item) => `<div class="pb-row"><div class="pb-time">Draft</div>${draftCard(item)}</div>`).join('')}</div>`;
            }
        } else if (activeTab === 'approvals') {
            const waiting = currentQueue.filter(TAB_MATCH.approvals).filter(PB.matchesTag);
            if (!waiting.length) {
                container.innerHTML = emptyState('Nothing is waiting for your pick on Telegram.', seeSent);
            } else {
                renderCardsByDay(container, waiting, queueCard, false);
            }
        } else {
            const sent = currentQueue.filter(TAB_MATCH.sent).filter(PB.matchesTag);
            if (!sent.length) {
                container.innerHTML = emptyState('Nothing has been published yet.');
            } else {
                renderCardsByDay(container, sent, sentCard, true);
            }
        }
        applyClamps(container);
    };

    function applyClamps(root) {
        root.querySelectorAll('[data-clamp]').forEach((text) => {
            const more = text.nextElementSibling;
            if (more && more.hasAttribute('data-more') && text.scrollHeight > text.clientHeight + 2) {
                more.hidden = false;
            }
        });
    }

    // ------------------------------------------------------------------
    // Calendar: week view (the month view is the page's own)
    // ------------------------------------------------------------------
    PB.calendarRange = () => calendarRange;

    function startOfWeek(day) {
        return addDays(day, -weekdayOf(day));
    }

    PB.renderWeek = function (container, monthLabel, summary) {
        if (!weekStart) weekStart = startOfWeek(todayInTz());
        container.classList.remove('is-list');
        container.classList.add('is-week');
        const days = Array.from({ length: 7 }, (_, index) => addDays(weekStart, index));
        const first = zonedToUtc(days[0].y, days[0].m, days[0].d, 12, 0, settings.timeZone);
        const last = zonedToUtc(days[6].y, days[6].m, days[6].d, 12, 0, settings.timeZone);
        monthLabel.textContent = `${first.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} – ${last.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;

        const items = currentQueue.filter((item) => !isDraft(item) && PB.matchesTag(item));
        const slotTimes = showSlots ? upcomingSlots(60) : [];
        const today = todayInTz();
        const todayKey = `${today.y}-${today.m}-${today.d}`;
        let count = 0;

        const head = `<div class="pb-week-corner"></div>` + days.map((day) => {
            const label = new Date(Date.UTC(day.y, day.m - 1, day.d)).toLocaleDateString(undefined, { timeZone: 'UTC', weekday: 'short', day: 'numeric' });
            return `<div class="pb-week-day${`${day.y}-${day.m}-${day.d}` === todayKey ? ' today' : ''}">${escapeHtml(label)}</div>`;
        }).join('');

        let cells = '';
        for (let hour = 0; hour < 24; hour += 1) {
            const hourLabel = new Date(Date.UTC(2020, 0, 1, hour)).toLocaleTimeString(undefined, { timeZone: 'UTC', hour: 'numeric' });
            cells += `<div class="pb-week-hour">${escapeHtml(hourLabel)}</div>`;
            days.forEach((day) => {
                const start = zonedToUtc(day.y, day.m, day.d, hour, 0, settings.timeZone).getTime();
                const end = start + 60 * MINUTE;
                const inHour = items.filter((item) => {
                    const time = new Date(item.scheduledFor).getTime();
                    return time >= start && time < end;
                });
                count += inHour.length;
                const slotHere = slotTimes.filter((time) => time >= start && time < end && !inHour.some((item) => sameMinute(new Date(item.scheduledFor).getTime(), time)));
                const chips = inHour.map((item) => `<button type="button" class="pb-week-post ${queueStatusClass(item.status)}"
                        onclick="openQueueDay('${escapeHtml(window.queueItemDayKey ? queueItemDayKey(item) : '')}')"
                        title="${escapeHtml(String(item.content || '').slice(0, 140))}">
                        ${escapeHtml(fmtTime(new Date(item.scheduledFor).getTime()))} · ${escapeHtml(formatQueueType(item))}</button>`).join('') +
                    slotHere.map((time) => `<button type="button" class="pb-week-slot" onclick="PB.newAt(${time})">${escapeHtml(fmtTime(time))} + New</button>`).join('');
                const future = end > Date.now();
                cells += `<div class="pb-week-cell${future ? ' is-future' : ''}" ${future && !chips ? `data-new="${Math.max(start, Date.now() + 5 * MINUTE)}"` : ''}>${chips}</div>`;
            });
        }
        container.innerHTML = `<div class="pb-week">${head}${cells}</div>`;
        summary.textContent = count ? `${count} post${count === 1 ? '' : 's'} this week.` : 'No posts this week. Click an hour to schedule one.';
        const scroller = container.querySelector('.pb-week');
        if (scroller) scroller.scrollTop = 7 * 44;
    };

    function moveWeek(direction) {
        weekStart = direction === 0 ? startOfWeek(todayInTz()) : addDays(weekStart || startOfWeek(todayInTz()), direction * 7);
        renderQueueCalendar();
    }

    // ------------------------------------------------------------------
    // Settings: posting times, time zone, goal
    // ------------------------------------------------------------------
    PB.load = async function () {
        try {
            const response = await fetch('/publishing/settings');
            const data = await response.json();
            if (data && data.success && data.settings) settings = data.settings;
            else throw new Error(data && data.error ? data.error : `status ${response.status}`);
        } catch (error) {
            notifyError(`Could not load your posting times (${error.message}). Showing the defaults; refresh before scheduling.`);
        }
        renderHeaderBits();
        renderQueueCalendar();
    };

    PB.settings = () => settings;

    function postsThisWeek() {
        const start = startOfWeek(todayInTz());
        const from = zonedToUtc(start.y, start.m, start.d, 0, 0, settings.timeZone).getTime();
        const to = from + 7 * DAY;
        return currentQueue.filter((item) => !isDraft(item) && ['scheduled', 'published', 'pending_confirmation', 'publishing'].includes(item.status))
            .filter((item) => {
                const time = new Date(item.publishedAt || item.scheduledFor).getTime();
                return time >= from && time < to;
            }).length;
    }

    function renderHeaderBits() {
        const tz = document.getElementById('bfTz');
        if (tz) {
            tz.textContent = `🌐 ${cityOf(settings.timeZone)}`;
            tz.title = `Times in ${settings.timeZone}. Click to change.`;
        }
        const goal = document.getElementById('pbGoal');
        if (goal) {
            if (settings.goal) {
                const done = postsThisWeek();
                goal.innerHTML = `Posting goal: <b>${done} of ${settings.goal}</b> this week`;
            } else {
                goal.textContent = '+ Set a posting goal';
            }
        }
        const toggle = document.getElementById('pbToggleSlots');
        if (toggle) toggle.textContent = showSlots ? 'Hide posting times' : 'Show posting times';
    }
    PB.renderHeaderBits = renderHeaderBits;

    let draftSettings = null;

    function settingsBody() {
        const zones = typeof Intl.supportedValuesOf === 'function'
            ? Intl.supportedValuesOf('timeZone')
            : ['Asia/Kolkata', 'Asia/Dubai', 'Asia/Singapore', 'Europe/London', 'America/New_York', 'America/Los_Angeles', 'UTC'];
        if (!zones.includes(draftSettings.timeZone)) zones.unshift(draftSettings.timeZone);
        const columns = DAY_NAMES.map((name, day) => {
            const off = draftSettings.daysOff.includes(day);
            const times = draftSettings.slots[day] || [];
            return `<div class="pb-set-col${off ? ' is-off' : ''}">
                <div class="pb-set-day">${name}</div>
                <label class="pb-switch"><input type="checkbox" data-day-on="${day}" ${off ? '' : 'checked'}> ${off ? 'Off' : 'On'}</label>
                ${times.map((time) => `<div class="pb-set-time">${escapeHtml(PB.label12(time))}
                    <button type="button" data-remove="${day}|${time}" aria-label="Remove ${name} ${time}">×</button></div>`).join('') || '<div class="pb-muted pb-set-none">No times</div>'}
            </div>`;
        }).join('');
        const hours = Array.from({ length: 12 }, (_, index) => index + 1).map((hour) => `<option value="${hour}"${hour === 9 ? ' selected' : ''}>${String(hour).padStart(2, '0')}</option>`).join('');
        const minutes = Array.from({ length: 60 }, (_, index) => `<option value="${index}">${String(index).padStart(2, '0')}</option>`).join('');
        return `
            <div class="pb-set-row">
                <div><h4>Time zone</h4><p class="pb-muted">Used for your posting times and this page.</p></div>
                <select id="pbSetTz">${zones.map((zone) => `<option value="${escapeHtml(zone)}"${zone === draftSettings.timeZone ? ' selected' : ''}>${escapeHtml(zone.replace(/_/g, ' '))}</option>`).join('')}</select>
            </div>
            <div class="pb-set-row">
                <div><h4>Posting goal</h4><p class="pb-muted">How many posts you aim for each week.</p></div>
                <div class="pb-set-goal"><input type="number" id="pbSetGoal" min="1" max="50" placeholder="None" value="${draftSettings.goal || ''}"> posts / week</div>
            </div>
            <div class="pb-set-block">
                <h4>Posting times</h4>
                <p class="pb-muted">New posts added to the queue go out at the next free time below.</p>
                <div class="pb-set-grid">${columns}</div>
                <div class="pb-set-add">
                    <span>Add a posting time for</span>
                    <select id="pbAddDays">
                        <option value="all">Every day</option>
                        <option value="weekdays">Weekdays</option>
                        <option value="weekends">Weekends</option>
                        ${DAY_NAMES.map((name, day) => `<option value="${day}">${name}</option>`).join('')}
                    </select>
                    <span>at</span>
                    <select id="pbAddHour">${hours}</select>
                    <select id="pbAddMinute">${minutes}</select>
                    <select id="pbAddAmPm"><option>AM</option><option>PM</option></select>
                    <button type="button" class="pb-btn primary" id="pbAddSlot">Add posting time</button>
                    <span class="pb-spacer"></span>
                    <button type="button" class="pb-btn danger" id="pbClearSlots">Clear all</button>
                </div>
            </div>
            <div class="pb-set-message" id="pbSetMessage" aria-live="polite"></div>`;
    }

    PB.label12 = function (time) {
        const [hh, mm] = time.split(':').map(Number);
        const suffix = hh < 12 ? 'AM' : 'PM';
        return `${String(hh % 12 || 12).padStart(2, '0')}:${String(mm).padStart(2, '0')} ${suffix}`;
    };

    function redrawSettings() {
        document.getElementById('pbSettingsBody').innerHTML = settingsBody();
    }

    PB.openSettings = function () {
        if (!isSignedIn) {
            notifyError('Sign in to set posting times.');
            return;
        }
        draftSettings = JSON.parse(JSON.stringify(settings));
        draftSettings.daysOff = draftSettings.daysOff || [];
        redrawSettings();
        document.getElementById('pbSettingsModal').style.display = 'flex';
    };

    PB.closeSettings = function () {
        document.getElementById('pbSettingsModal').style.display = 'none';
    };

    async function saveSettings(button) {
        const goalValue = document.getElementById('pbSetGoal').value.trim();
        draftSettings.timeZone = document.getElementById('pbSetTz').value;
        draftSettings.goal = goalValue ? Number(goalValue) : null;
        const message = document.getElementById('pbSetMessage');
        button.disabled = true;
        button.textContent = 'Saving…';
        try {
            const response = await fetch('/publishing/settings', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(draftSettings)
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data.success) throw new Error(data.error || 'Could not save the posting times.');
            settings = data.settings;
            PB.closeSettings();
            notifySuccess('Posting times saved.');
            renderHeaderBits();
            renderQueueCalendar();
        } catch (error) {
            message.textContent = error.message;
        } finally {
            button.disabled = false;
            button.textContent = 'Save';
        }
    }

    function onSettingsClick(event) {
        const remove = event.target.closest('[data-remove]');
        if (remove) {
            const [day, time] = remove.dataset.remove.split('|');
            draftSettings.slots[day] = (draftSettings.slots[day] || []).filter((entry) => entry !== time);
            redrawSettings();
            return;
        }
        if (event.target.id === 'pbAddSlot') {
            let hour = Number(document.getElementById('pbAddHour').value) % 12;
            if (document.getElementById('pbAddAmPm').value === 'PM') hour += 12;
            const time = `${String(hour).padStart(2, '0')}:${String(document.getElementById('pbAddMinute').value).padStart(2, '0')}`;
            const which = document.getElementById('pbAddDays').value;
            const days = which === 'all' ? [0, 1, 2, 3, 4, 5, 6]
                : which === 'weekdays' ? [1, 2, 3, 4, 5]
                    : which === 'weekends' ? [0, 6] : [Number(which)];
            days.forEach((day) => {
                const list = draftSettings.slots[day] || [];
                if (!list.includes(time)) list.push(time);
                draftSettings.slots[day] = list.sort();
            });
            redrawSettings();
            return;
        }
        if (event.target.id === 'pbClearSlots') {
            if (event.target.dataset.confirm !== '1') {
                event.target.dataset.confirm = '1';
                event.target.textContent = 'Click again to clear';
                return;
            }
            [0, 1, 2, 3, 4, 5, 6].forEach((day) => { draftSettings.slots[day] = []; });
            redrawSettings();
        }
    }

    function onSettingsChange(event) {
        const dayToggle = event.target.closest('[data-day-on]');
        if (dayToggle) {
            const day = Number(dayToggle.dataset.dayOn);
            draftSettings.daysOff = dayToggle.checked
                ? draftSettings.daysOff.filter((entry) => entry !== day)
                : [...new Set([...draftSettings.daysOff, day])];
            draftSettings.timeZone = document.getElementById('pbSetTz').value;
            const goal = document.getElementById('pbSetGoal').value.trim();
            draftSettings.goal = goal ? Number(goal) : null;
            redrawSettings();
        }
    }

    // ------------------------------------------------------------------
    // Composer: scheduling choices, draft, preview, create another
    // ------------------------------------------------------------------
    const MODE_LABELS = { next: 'Add to queue', prioritize: 'Prioritize', now: 'Share now', custom: 'Schedule post' };

    PB.onComposerOpen = function (options) {
        const mode = document.getElementById('composerMode');
        const tags = document.getElementById('composerTags');
        const another = document.getElementById('composerAnother');
        if (tags) tags.value = (options && options.tags) || '';
        if (another && !(options && options.keepAnother)) another.checked = false;
        if (mode) {
            if (options && options.when) {
                mode.value = 'custom';
                document.getElementById('composerWhen').value = toLocalInputInTz(options.when);
            } else {
                mode.value = PB.nextAvailableSlot() ? 'next' : 'custom';
                // Default custom time: the next full hour, in the channel's zone.
                const nextHour = Math.ceil((Date.now() + MINUTE) / (60 * MINUTE)) * 60 * MINUTE;
                document.getElementById('composerWhen').value = toLocalInputInTz(nextHour);
            }
            PB.onModeChange();
        }
        if (options && options.content) {
            document.getElementById('composerContent').value = options.content;
            if (typeof updateComposerCount === 'function') updateComposerCount();
        }
        PB.updatePreview();
    };

    // The composer's date and time box shows the channel's time zone (the
    // hint under it says which), and is read back in that zone.
    function toLocalInputInTz(time) {
        const p = tzParts(time, settings.timeZone);
        const pad = (value) => String(value).padStart(2, '0');
        return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.hh)}:${pad(p.mm)}`;
    }

    function fromInputInTz(value) {
        const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(value || ''));
        if (!match) return NaN;
        const [, y, m, d, hh, mm] = match.map(Number);
        return zonedToUtc(y, m, d, hh, mm, settings.timeZone).getTime();
    }

    PB.onModeChange = function () {
        const mode = document.getElementById('composerMode').value;
        document.getElementById('composerWhenWrap').hidden = mode !== 'custom';
        const hint = document.getElementById('composerModeHint');
        if (mode === 'next') {
            const next = PB.nextAvailableSlot();
            hint.textContent = next
                ? `Next free posting time: ${new Date(next).toLocaleString(undefined, { timeZone: settings.timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
                : 'No free posting times in the next 60 days. Add some in Manage posting times.';
        } else if (mode === 'prioritize') {
            const plan = planPrioritize();
            hint.textContent = plan
                ? `Goes out first, at ${new Date(plan.when).toLocaleString(undefined, { timeZone: settings.timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}${plan.moves.length ? `; ${plan.moves.length} queued post${plan.moves.length === 1 ? '' : 's'} move back one slot` : ''}.`
                : 'No posting times set. Add some in Manage posting times.';
        } else if (mode === 'now') {
            hint.textContent = 'Publishes to LinkedIn right away.';
        } else {
            hint.textContent = `Times in ${settings.timeZone}.`;
        }
        document.getElementById('composerSubmit').textContent = MODE_LABELS[mode] || 'Schedule post';
    };

    PB.updatePreview = function () {
        const box = document.getElementById('composerPreviewBody');
        if (!box) return;
        const text = document.getElementById('composerContent').value.trim();
        const tags = parseTags();
        const thumb = document.getElementById('composerImageThumb');
        const hasImage = !document.getElementById('composerImagePreview').hidden && thumb && thumb.src;
        box.innerHTML = text || hasImage
            ? `<div class="pb-preview-head"><span class="pb-avatar">in</span><div><b>You</b><div class="pb-muted">Now · 🌐</div></div></div>
               <div class="pb-preview-text" data-clamp>${escapeHtml(text).replace(/\n/g, '<br>')}</div>
               <button type="button" class="pb-more" data-more hidden>…see more</button>
               ${hasImage ? `<img class="pb-preview-image" src="${thumb.src}" alt="">` : ''}
               ${tags.length ? `<div class="pb-muted">Tags (only in PostCraft): ${tags.map((tag) => `#${escapeHtml(tag)}`).join(' ')}</div>` : ''}`
            : '<div class="pb-muted pb-preview-empty">Your post\'s preview appears here.</div>';
        applyClamps(box);
    };

    function parseTags() {
        const input = document.getElementById('composerTags');
        return input ? input.value.split(',').map((tag) => tag.trim().replace(/^#/, '')).filter(Boolean).slice(0, 10) : [];
    }

    function resetComposerForAnother() {
        document.getElementById('composerContent').value = '';
        document.getElementById('composerTopic').value = '';
        if (typeof clearComposerImage === 'function') clearComposerImage();
        if (typeof updateComposerCount === 'function') updateComposerCount();
        PB.onModeChange();
        PB.updatePreview();
    }

    async function requestJson(url, options) {
        const response = await fetch(url, options);
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.success === false) {
            throw new Error(data.error || data.details || (data.item && data.item.error) || `Request failed (${response.status}).`);
        }
        return data;
    }

    function composerPayload() {
        return {
            content: document.getElementById('composerContent').value.trim(),
            tags: parseTags(),
            image: window.composerImage
                ? { ...window.composerImage, alt: document.getElementById('composerImageAlt').value.trim() }
                : (typeof composerImage !== 'undefined' && composerImage
                    ? { ...composerImage, alt: document.getElementById('composerImageAlt').value.trim() }
                    : null)
        };
    }

    async function finishComposer(message) {
        const another = document.getElementById('composerAnother');
        notifySuccess(message);
        if (another && another.checked) {
            resetComposerForAnother();
        } else {
            closeComposer();
        }
        await refreshOverview();
    }

    PB.submitComposer = async function (event) {
        event.preventDefault();
        const message = document.getElementById('composerMessage');
        const button = document.getElementById('composerSubmit');
        const payload = composerPayload();
        if (!payload.content) {
            message.textContent = 'Write the post first.';
            return;
        }
        const mode = document.getElementById('composerMode').value;
        let when = null;
        let plan = null;
        if (mode === 'next') {
            when = PB.nextAvailableSlot();
            if (!when) { message.textContent = 'No free posting times. Add some in Manage posting times, or pick a date and time.'; return; }
        } else if (mode === 'prioritize') {
            plan = planPrioritize();
            if (!plan) { message.textContent = 'No posting times set. Add some in Manage posting times.'; return; }
            when = plan.when;
        } else if (mode === 'now') {
            when = Date.now();
        } else {
            when = fromInputInTz(document.getElementById('composerWhen').value);
            if (Number.isNaN(when)) { message.textContent = 'Choose a valid date and time.'; return; }
            if (when < Date.now() - MINUTE) { message.textContent = 'That time has already passed. Pick a later time, or choose Now.'; return; }
        }

        await PostCraftUI.withBusy(button, mode === 'now' ? 'Publishing…' : 'Saving…', async () => {
            try {
                const created = await requestJson('/publishing/queue', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ...payload, scheduledFor: new Date(when).toISOString() })
                });
                // Then move the queued posts back one slot each (last first).
                // If a move fails, the new post is already saved and the
                // message says which post still needs moving.
                if (plan) {
                    for (const move of [...plan.moves].reverse()) {
                        try {
                            await requestJson(`/publishing/queue/${encodeURIComponent(move.id)}`, {
                                method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ scheduledFor: new Date(move.to).toISOString() })
                            });
                        } catch (error) {
                            notifyError(`Your post was added, but a queued post could not be moved back: ${error.message}`);
                            break;
                        }
                    }
                }
                if (mode === 'now') {
                    const published = await requestJson(`/publishing/queue/${encodeURIComponent(created.item.id)}/publish`, { method: 'POST' })
                        .catch((error) => ({ success: false, error: error.message }));
                    if (!published.success) {
                        throw new Error(`Saved, but publishing failed: ${(published.item && published.item.error) || published.error || 'unknown error'}. It is in your queue.`);
                    }
                    await finishComposer('Published to LinkedIn.');
                } else {
                    await finishComposer(mode === 'prioritize' ? 'Post added to the top of your queue.' : mode === 'next' ? 'Post added to your queue.' : 'Post scheduled.');
                }
            } catch (error) {
                message.textContent = error.message;
                await refreshOverview();
            }
        });
    };

    PB.saveDraft = async function (button) {
        const message = document.getElementById('composerMessage');
        const payload = composerPayload();
        if (!payload.content) {
            message.textContent = 'Write something before saving a draft.';
            return;
        }
        await PostCraftUI.withBusy(button, 'Saving…', async () => {
            try {
                await requestJson('/publishing/queue', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ...payload, draft: true })
                });
                await finishComposer('Draft saved.');
            } catch (error) {
                message.textContent = error.message;
            }
        });
    };

    PB.newAt = function (time) {
        if (!isSignedIn) {
            notifyError('Sign in before writing a post.');
            return;
        }
        openComposer({ when: time });
    };

    PB.addDraftToQueue = async function (id, button) {
        const next = PB.nextAvailableSlot();
        if (!next) {
            notifyError('No free posting times. Add some in Manage posting times, or use Edit to pick a time.');
            return;
        }
        await PostCraftUI.withBusy(button, 'Adding…', async () => {
            try {
                await requestJson(`/publishing/queue/${encodeURIComponent(id)}`, {
                    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ scheduledFor: new Date(next).toISOString() })
                });
                notifySuccess('Draft added to your queue.');
                await refreshOverview();
            } catch (error) {
                notifyError(error.message);
            }
        });
    };

    PB.duplicate = function (id) {
        const item = currentQueue.find((entry) => entry.id === id);
        if (!item) return;
        openComposer({ content: String(item.content || ''), tags: tagsOf(item).join(', ') });
    };

    PB.copyLink = async function (url) {
        try {
            await navigator.clipboard.writeText(url);
            notifySuccess('Link copied.');
        } catch (error) {
            notifyError('Could not copy. The link is: ' + url);
        }
    };

    // ------------------------------------------------------------------
    // Wiring
    // ------------------------------------------------------------------
    PB.setRange = function (range) {
        calendarRange = range;
        document.querySelectorAll('[data-range]').forEach((button) => {
            button.setAttribute('aria-pressed', String(button.dataset.range === range));
        });
        if (range === 'week' && !weekStart) weekStart = startOfWeek(todayInTz());
        renderQueueCalendar();
    };

    PB.toggleSlots = function () {
        showSlots = !showSlots;
        renderHeaderBits();
        renderQueueCalendar();
        closeMenus();
    };

    function closeMenus(except) {
        document.querySelectorAll('.pb-menu-list').forEach((list) => {
            if (list !== except) list.hidden = true;
        });
    }

    document.addEventListener('click', (event) => {
        const menuButton = event.target.closest('[data-menu]');
        if (menuButton) {
            const list = menuButton.parentElement.querySelector('.pb-menu-list');
            closeMenus(list);
            list.hidden = !list.hidden;
            return;
        }
        if (!event.target.closest('.pb-menu-list')) closeMenus();

        const more = event.target.closest('[data-more]');
        if (more) {
            const text = more.previousElementSibling;
            text.removeAttribute('data-clamp');
            text.classList.add('is-open');
            more.hidden = true;
            return;
        }

        const weekCell = event.target.closest('.pb-week-cell[data-new]');
        if (weekCell && !event.target.closest('button')) {
            PB.newAt(Number(weekCell.dataset.new));
        }
    });

    document.addEventListener('DOMContentLoaded', () => {
        const settingsModal = document.getElementById('pbSettingsModal');
        if (settingsModal) {
            settingsModal.addEventListener('click', (event) => {
                if (event.target === settingsModal) PB.closeSettings();
                else onSettingsClick(event);
            });
            settingsModal.addEventListener('change', onSettingsChange);
            document.getElementById('pbSettingsSave').addEventListener('click', (event) => saveSettings(event.currentTarget));
        }
        const tagSelect = document.getElementById('pbTagFilter');
        if (tagSelect) {
            tagSelect.addEventListener('change', () => {
                tagFilter = tagSelect.value;
                renderQueueCalendar();
            });
        }
        ['composerContent', 'composerTags', 'composerImageAlt'].forEach((id) => {
            const field = document.getElementById(id);
            if (field) field.addEventListener('input', PB.updatePreview);
        });
        const imageInput = document.getElementById('composerImageInput');
        if (imageInput) imageInput.addEventListener('change', () => setTimeout(PB.updatePreview, 800));

        // In List view the arrows and Today move by day; in Week view by week.
        [['calPrev', -1], ['calNext', 1], ['calToday', 0]].forEach(([id, direction]) => {
            const button = document.getElementById(id);
            if (!button) return;
            button.addEventListener('click', (event) => {
                if (viewMode === 'list' && activeTab === 'queue') {
                    event.stopImmediatePropagation();
                    moveDay(direction);
                } else if (calendarRange === 'week' && viewMode === 'calendar') {
                    event.stopImmediatePropagation();
                    moveWeek(direction);
                }
            }, true);
        });
        const dayPicker = document.getElementById('pbDayPicker');
        if (dayPicker) {
            dayPicker.addEventListener('change', () => {
                if (dayPicker.value) PB.showDay(dayPicker.value);
            });
        }
    });

    window.PB = PB;
})();
