/**
 * News freshness, time-zone scheduling and endpoint protection tests.
 *
 * Runnable with: node tests/news-and-scheduling.test.js
 *
 * Nothing here talks to Supabase, LinkedIn, Telegram, Groq or any news feed:
 * the environment is blanked before the app is loaded, and records are kept
 * in a throw-away folder.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Must be set before any app module is required.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'postcraft-test-'));
process.env.POSTCRAFT_DATA_DIR = dataDir;
process.env.VERCEL = '1';                    // no listen(), no scheduler, no Telegram polling
process.env.SUPABASE_URL = '';
process.env.SUPABASE_SERVICE_ROLE_KEY = '';
process.env.SUPABASE_SECRET_KEY = '';
process.env.SUPABASE_SERVICE_KEY = '';
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.GROQ_API_KEY = 'test-key-not-used';
process.env.LINKEDIN_OAUTH_STATE_SECRET = 'test-secret';
process.env.CRON_SECRET = 'test-cron-secret';

const results = [];

async function runTest(label, fn) {
    try {
        await fn();
        results.push({ label, ok: true });
        console.log('  ✅ PASS  ' + label);
    } catch (error) {
        results.push({ label, ok: false });
        console.log('  ❌ FAIL  ' + label);
        console.log('           ' + error.message);
    }
}

const HOUR = 3600000;

(async function main() {
    const newsService = require('../services/newsService');
    const scheduler = require('../services/schedulerService');
    const LinkedInPostGenerator = require('../linkedinPostGenerator');

    // ------------------------------------------------------------------
    // News: only fresh, unused stories
    // ------------------------------------------------------------------
    const now = Date.parse('2026-11-24T06:00:00Z');
    const article = (title, hoursOld, extra = {}) => ({
        title,
        link: 'https://news.example/' + title.toLowerCase().replace(/\s+/g, '-'),
        summary: title,
        publishedAt: hoursOld === null ? null : new Date(now - hoursOld * HOUR).toISOString(),
        ...extra
    });

    await runTest('news: newest first, and stories older than 48h are left out when enough fresh ones exist', () => {
        const pool = [article('Old story', 100), article('Today B', 5), article('Today A', 1), article('Yesterday', 30)];
        const picked = newsService.selectFreshArticles(pool, { now, limit: 3 });
        assert.deepStrictEqual(picked.map((item) => item.title), ['Today A', 'Today B', 'Yesterday']);
    });

    await runTest('news: widens to the last 7 days only when fresh stories run short, never beyond', () => {
        const pool = [article('Today', 2), article('Four days old', 96), article('Three weeks old', 24 * 21)];
        const picked = newsService.selectFreshArticles(pool, { now, limit: 3 });
        assert.deepStrictEqual(picked.map((item) => item.title), ['Today', 'Four days old']);
    });

    await runTest('news: a story already used (by link or by headline) is never offered again', () => {
        const pool = [article('Used by link', 1), article('Used by title', 2), article('Brand new', 3)];
        const picked = newsService.selectFreshArticles(pool, {
            now,
            excludeUrls: new Set([pool[0].link]),
            excludeTitles: ['used by TITLE']
        });
        assert.deepStrictEqual(picked.map((item) => item.title), ['Brand new']);
    });

    await runTest('news: an undated story does not pass as fresh', () => {
        const pool = [article('No date', null), article('Dated', 10)];
        const picked = newsService.selectFreshArticles(pool, { now });
        assert.deepStrictEqual(picked.map((item) => item.title), ['Dated']);
    });

    await runTest('news: custom topics are cleaned into a safe search phrase', () => {
        assert.strictEqual(newsService.normalizeCategory('  Electric   Vehicles!! <script> '), 'electric vehicles script');
        assert.strictEqual(newsService.normalizeCategory('TECH'), 'tech');
        assert.ok(newsService.normalizeCategory('x'.repeat(200)).length <= 40);
    });

    // ------------------------------------------------------------------
    // Post text
    // ------------------------------------------------------------------
    await runTest('post text: links keep their underscores, markdown is removed', () => {
        const generator = new LinkedInPostGenerator();
        const cleaned = generator.cleanLinkedInText('Read https://site.com/a_b_c/d_e and _this_ plus **that**');
        assert.strictEqual(cleaned, 'Read https://site.com/a_b_c/d_e and this plus that');
    });

    await runTest('post text: the story link is always present, placed above the hashtags', () => {
        const generator = new LinkedInPostGenerator();
        const fixed = generator.ensureArticleLink('Body.\n\n#One #Two', { link: 'https://news.example/x' });
        assert.strictEqual(fixed, 'Body.\n\nRead more: https://news.example/x\n\n#One #Two');
    });

    // ------------------------------------------------------------------
    // Scheduling in the user's own time zone
    // ------------------------------------------------------------------
    await runTest('schedule: 10:00 in Asia/Kolkata is stored as 04:30 UTC', () => {
        const slots = scheduler.buildScheduleSlots(7, '2026-11-24', '2026-11-30', 10, { timeZone: 'Asia/Kolkata' });
        assert.strictEqual(slots.length, 7);
        assert.strictEqual(slots[0].toISOString(), '2026-11-24T04:30:00.000Z');
        assert.strictEqual(slots[6].toISOString(), '2026-11-30T04:30:00.000Z');
    });

    await runTest('schedule: the hour stays 10:00 on the clock across a daylight-saving change', () => {
        const beforeChange = scheduler.zonedTimeToUtc(2026, 3, 7, 10, 'America/New_York');
        const afterChange = scheduler.zonedTimeToUtc(2026, 3, 8, 10, 'America/New_York');
        assert.strictEqual(beforeChange.toISOString(), '2026-03-07T15:00:00.000Z');
        assert.strictEqual(afterChange.toISOString(), '2026-03-08T14:00:00.000Z');
    });

    await runTest('schedule: a time that has already passed today is skipped', () => {
        const slots = scheduler.buildScheduleSlots(7, '2026-11-24', '2026-11-30', 10, {
            timeZone: 'Asia/Kolkata',
            notBefore: new Date('2026-11-24T05:00:00Z') // 10:30 in Kolkata
        });
        assert.strictEqual(slots.length, 6);
        assert.strictEqual(slots[0].toISOString(), '2026-11-25T04:30:00.000Z');
    });

    await runTest('schedule: 8 posts a week adds a second, later slot on the first day', () => {
        const slots = scheduler.buildScheduleSlots(8, '2026-11-24', '2026-11-30', 10, { timeZone: 'UTC' });
        assert.strictEqual(slots.length, 8);
        assert.strictEqual(slots[1].toISOString(), '2026-11-24T14:00:00.000Z');
    });

    // ------------------------------------------------------------------
    // Endpoints: sign-in required, cron secret required, queue management
    // ------------------------------------------------------------------
    const app = require('../index');
    const { createSessionToken, getLinkedInOAuthConfig } = require('../services/oauthService');
    const store = require('../services/publishingStore');

    const server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    const cookieFor = (userId) => 'postcraft_session=' + createSessionToken(getLinkedInOAuthConfig(), {
        userId,
        email: userId + '@example.test',
        displayName: userId,
        linkedinMemberId: userId
    });
    const call = async (method, url, { cookie, body, headers } = {}) => {
        const response = await fetch(base + url, {
            method,
            headers: {
                ...(body ? { 'Content-Type': 'application/json' } : {}),
                ...(cookie ? { Cookie: cookie } : {}),
                ...(headers || {})
            },
            body: body ? JSON.stringify(body) : undefined
        });
        let json = null;
        try { json = await response.json(); } catch (error) { /* not json */ }
        return { status: response.status, json };
    };

    try {
        await runTest('endpoints: AI and Telegram routes reject visitors who are not signed in', async () => {
            const attempts = [
                ['POST', '/generate', { startDate: '2026-11-24', endDate: '2026-11-25' }],
                ['POST', '/improve-post', { currentPost: 'x', userRequest: 'y' }],
                ['POST', '/telegram/send-verification', { chatId: '12345' }],
                ['GET', '/model-status'],
                ['POST', '/reset-models', {}]
            ];
            for (const [method, url, body] of attempts) {
                const response = await call(method, url, { body });
                assert.strictEqual(response.status, 401, method + ' ' + url + ' returned ' + response.status);
            }
        });

        await runTest('endpoints: the cron route needs the secret', async () => {
            assert.strictEqual((await call('GET', '/api/cron/publish')).status, 401);
            assert.strictEqual((await call('GET', '/api/cron/publish', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
            const allowed = await call('GET', '/api/cron/publish', { headers: { Authorization: 'Bearer test-cron-secret' } });
            assert.strictEqual(allowed.status, 200);
            assert.strictEqual(allowed.json.success, true);
        });

        await runTest('endpoints: "send to Telegram" cannot be pointed at someone else\'s chat', async () => {
            const response = await call('POST', '/telegram/send-verification', {
                cookie: cookieFor('user_without_telegram'),
                body: { chatId: '999999' }
            });
            assert.strictEqual(response.status, 200);
            assert.strictEqual(response.json.success, false);
            assert.ok(/Link Telegram/i.test(response.json.error), response.json.error);
        });

        // A signed-in user with a connected account, created straight in the local store.
        const alice = cookieFor('alice');
        const aliceContext = { userId: 'alice' };
        await store.saveAccount({
            id: 'account_alice',
            userId: 'alice',
            platform: 'linkedin',
            displayName: 'Alice',
            accessToken: 'not-a-real-token',
            authorUrn: 'urn:li:person:alice',
            status: 'connected',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        }, aliceContext);

        const tomorrow = new Date(Date.now() + 24 * HOUR);
        const inTenDays = new Date(Date.now() + 10 * 24 * HOUR);
        const ymd = (date) => date.toISOString().slice(0, 10);
        let scheduleId = '';
        let queue = [];

        await runTest('schedule: the chosen topics and rotation reach the queue (they were ignored before)', async () => {
            const created = await call('POST', '/publishing/schedules', {
                cookie: alice,
                body: {
                    platform: 'linkedin',
                    accountId: 'account_alice',
                    postsPerWeek: 7,
                    preferredHour: 9,
                    startDate: ymd(tomorrow),
                    endDate: ymd(inTenDays),
                    mode: 'rotation',
                    categories: ['dental', 'Electric Vehicles'],
                    timeZone: 'Asia/Kolkata'
                }
            });
            assert.strictEqual(created.status, 200, JSON.stringify(created.json));
            scheduleId = created.json.schedule.id;
            assert.deepStrictEqual(created.json.schedule.categories, ['dental', 'electric vehicles']);

            const overview = await call('GET', '/publishing/overview', { cookie: alice });
            queue = overview.json.queue.sort((a, b) => new Date(a.scheduledFor) - new Date(b.scheduledFor));
            assert.strictEqual(queue.length, 10);
            assert.deepStrictEqual(queue.slice(0, 4).map((item) => item.metadata.category), ['dental', 'electric vehicles', 'dental', 'electric vehicles']);
            // 09:00 in Kolkata is 03:30 UTC.
            assert.ok(queue.every((item) => item.scheduledFor.endsWith('T03:30:00.000Z')), queue[0].scheduledFor);
        });

        await runTest('queue: a post can be moved to another time', async () => {
            const target = new Date(Date.now() + 20 * 24 * HOUR).toISOString();
            const moved = await call('PATCH', '/publishing/queue/' + queue[0].id, { cookie: alice, body: { scheduledFor: target } });
            assert.strictEqual(moved.status, 200, JSON.stringify(moved.json));
            const overview = await call('GET', '/publishing/overview', { cookie: alice });
            const item = overview.json.queue.find((entry) => entry.id === queue[0].id);
            assert.strictEqual(new Date(item.scheduledFor).toISOString(), target);
            assert.strictEqual(item.status, 'scheduled');
        });

        await runTest('queue: writing your own text marks the post as yours', async () => {
            const edited = await call('PATCH', '/publishing/queue/' + queue[1].id, { cookie: alice, body: { content: 'My own words.' } });
            assert.strictEqual(edited.status, 200);
            const overview = await call('GET', '/publishing/overview', { cookie: alice });
            const item = overview.json.queue.find((entry) => entry.id === queue[1].id);
            assert.strictEqual(item.content, 'My own words.');
            assert.strictEqual(item.metadata.contentStatus, 'manually_edited');
            assert.strictEqual(item.metadata.category, 'electric vehicles');
        });

        await runTest('queue: a post can be deleted, and only by its owner', async () => {
            const stranger = await call('DELETE', '/publishing/queue/' + queue[2].id, { cookie: cookieFor('mallory') });
            assert.strictEqual(stranger.status, 404);

            const removed = await call('DELETE', '/publishing/queue/' + queue[2].id, { cookie: alice });
            assert.strictEqual(removed.status, 200);
            const overview = await call('GET', '/publishing/overview', { cookie: alice });
            assert.strictEqual(overview.json.queue.length, 9);
            assert.ok(!overview.json.queue.some((entry) => entry.id === queue[2].id));
        });

        await runTest('schedule: deleting a schedule removes its posts too', async () => {
            const stranger = await call('DELETE', '/publishing/schedules/' + scheduleId, { cookie: cookieFor('mallory') });
            assert.strictEqual(stranger.status, 404);

            const removed = await call('DELETE', '/publishing/schedules/' + scheduleId, { cookie: alice });
            assert.strictEqual(removed.status, 200);
            assert.strictEqual(removed.json.removedQueueItems, 9);
            const overview = await call('GET', '/publishing/overview', { cookie: alice });
            assert.strictEqual(overview.json.schedules.length, 0);
            assert.strictEqual(overview.json.queue.length, 0);
        });

        await runTest('composer: a hand-written post is scheduled, and bad input is refused', async () => {
            const soon = new Date(Date.now() + 2 * HOUR).toISOString();
            const empty = await call('POST', '/publishing/queue', { cookie: alice, body: { content: '  ', scheduledFor: soon } });
            assert.strictEqual(empty.status, 400);
            const past = await call('POST', '/publishing/queue', { cookie: alice, body: { content: 'Hello', scheduledFor: new Date(Date.now() - 2 * HOUR).toISOString() } });
            assert.strictEqual(past.status, 400);
            const noAccount = await call('POST', '/publishing/queue', { cookie: cookieFor('bob'), body: { content: 'Hello', scheduledFor: soon } });
            assert.strictEqual(noAccount.status, 400);

            const created = await call('POST', '/publishing/queue', { cookie: alice, body: { content: 'My composed post.', scheduledFor: soon } });
            assert.strictEqual(created.status, 201, JSON.stringify(created.json));
            const overview = await call('GET', '/publishing/overview', { cookie: alice });
            const item = overview.json.queue.find((entry) => entry.id === created.json.item.id);
            assert.strictEqual(item.status, 'scheduled');
            assert.strictEqual(item.content, 'My composed post.');
            assert.strictEqual(item.metadata.source, 'manual');
            assert.strictEqual(item.accountId, 'account_alice');
        });

        await runTest('approvals: a Telegram choice left open for two days is closed, not published', async () => {
            await store.saveQueueItem({
                id: 'queue_stale_approval',
                userId: 'alice',
                scheduleId: 'schedule_manual_account_alice',
                accountId: 'account_alice',
                platform: 'linkedin',
                status: 'pending_confirmation',
                scheduledFor: new Date(Date.now() - 3 * 24 * HOUR).toISOString(),
                createdAt: new Date().toISOString(),
                content: '',
                metadata: {}
            }, aliceContext);
            await scheduler.publishDueQueueItems({}, aliceContext);
            const state = await store.readState(aliceContext);
            const item = state.queue.find((entry) => entry.id === 'queue_stale_approval');
            assert.ok(item, 'stale item missing; queue ids: ' + state.queue.map((entry) => entry.id + ':' + entry.status).join(', '));
            assert.strictEqual(item.status, 'failed');
            assert.ok(/Expired/.test(item.error), item.error);
        });

        const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

        await runTest('composer image: saved with the post, kept out of lists, served back, bad files refused', async () => {
            const soon = new Date(Date.now() + 3 * HOUR).toISOString();
            const notPng = await call('POST', '/publishing/queue', { cookie: alice, body: { content: 'With image', scheduledFor: soon, image: { data: Buffer.from('hello').toString('base64'), mimeType: 'image/png' } } });
            assert.strictEqual(notPng.status, 400, 'text pretending to be a PNG was accepted');
            const gif = await call('POST', '/publishing/queue', { cookie: alice, body: { content: 'With image', scheduledFor: soon, image: { data: PNG_1PX, mimeType: 'image/gif' } } });
            assert.strictEqual(gif.status, 400);

            const created = await call('POST', '/publishing/queue', { cookie: alice, body: { content: 'With image', scheduledFor: soon, image: { data: PNG_1PX, mimeType: 'image/png', alt: 'A dot' } } });
            assert.strictEqual(created.status, 201, JSON.stringify(created.json));
            assert.strictEqual(created.json.item.metadata.image.data, undefined, 'image bytes were sent back');

            const overview = await call('GET', '/publishing/overview', { cookie: alice });
            const item = overview.json.queue.find((entry) => entry.id === created.json.item.id);
            assert.strictEqual(item.metadata.image.hasImage, true);
            assert.strictEqual(item.metadata.image.alt, 'A dot');
            assert.strictEqual(item.metadata.image.data, undefined, 'image bytes were in the overview');

            const response = await fetch(base + '/publishing/queue/' + item.id + '/image', { headers: { Cookie: alice } });
            assert.strictEqual(response.status, 200);
            assert.strictEqual(response.headers.get('content-type'), 'image/png');
            const bytes = Buffer.from(await response.arrayBuffer());
            assert.ok(bytes.equals(Buffer.from(PNG_1PX, 'base64')));

            const stranger = await fetch(base + '/publishing/queue/' + item.id + '/image', { headers: { Cookie: cookieFor('mallory') } });
            assert.strictEqual(stranger.status, 404, 'another user could load the image');
        });

        await runTest('posting times: defaults, saving, and bad input refused', async () => {
            const first = await call('GET', '/publishing/settings', { cookie: alice });
            assert.strictEqual(first.status, 200);
            assert.strictEqual(first.json.settings.timeZone, 'Asia/Kolkata');
            assert.deepStrictEqual(first.json.settings.slots[2], ['09:00']);

            const bad = await call('PUT', '/publishing/settings', { cookie: alice, body: { timeZone: 'Mars/Base', slots: {} } });
            assert.strictEqual(bad.status, 400);
            const badTime = await call('PUT', '/publishing/settings', { cookie: alice, body: { timeZone: 'Asia/Kolkata', slots: { 1: ['25:00'] } } });
            assert.strictEqual(badTime.status, 400);

            const saved = await call('PUT', '/publishing/settings', {
                cookie: alice,
                body: { timeZone: 'Europe/London', goal: 4, slots: { 1: ['18:30', '08:15', '08:15'], 3: ['12:00'] }, daysOff: [3] }
            });
            assert.strictEqual(saved.status, 200, JSON.stringify(saved.json));
            const again = await call('GET', '/publishing/settings', { cookie: alice });
            assert.strictEqual(again.json.settings.timeZone, 'Europe/London');
            assert.strictEqual(again.json.settings.goal, 4);
            assert.deepStrictEqual(again.json.settings.slots[1], ['08:15', '18:30'], 'times are de-duplicated and sorted');
            assert.deepStrictEqual(again.json.settings.daysOff, [3]);
        });

        await runTest('drafts: saved without a time, never published, and scheduled later', async () => {
            const draft = await call('POST', '/publishing/queue', { cookie: alice, body: { content: 'A draft idea', draft: true, tags: ['#AI', 'AI', 'startups'] } });
            assert.strictEqual(draft.status, 201, JSON.stringify(draft.json));
            assert.strictEqual(draft.json.item.metadata.isDraft, true);
            assert.deepStrictEqual(draft.json.item.metadata.tags, ['AI', 'startups']);
            assert.notStrictEqual(draft.json.item.status, 'scheduled', 'a draft must never be in line to publish');

            const later = new Date(Date.now() + 5 * HOUR).toISOString();
            const scheduled = await call('PATCH', '/publishing/queue/' + draft.json.item.id, { cookie: alice, body: { scheduledFor: later } });
            assert.strictEqual(scheduled.status, 200);
            const overview = await call('GET', '/publishing/overview', { cookie: alice });
            const item = overview.json.queue.find((entry) => entry.id === draft.json.item.id);
            assert.strictEqual(item.status, 'scheduled');
            assert.strictEqual(item.metadata.isDraft, undefined);
            assert.deepStrictEqual(item.metadata.tags, ['AI', 'startups'], 'tags survive scheduling');

            const retagged = await call('PATCH', '/publishing/queue/' + item.id, { cookie: alice, body: { tags: ['growth'] } });
            assert.strictEqual(retagged.status, 200);
            assert.deepStrictEqual(retagged.json.item.metadata.tags, ['growth']);
        });

        await runTest('safety: drafts cannot be published, past times and bad sizes are refused', async () => {
            const draft = await call('POST', '/publishing/queue', { cookie: alice, body: { content: 'Never publish me', draft: true } });
            assert.strictEqual(draft.status, 201);
            const publish = await call('POST', '/publishing/queue/' + draft.json.item.id + '/publish', { cookie: alice });
            assert.strictEqual(publish.status, 409, 'a draft reached the publish step');
            await assert.rejects(() => scheduler.publishQueueItem(draft.json.item.id, { ...aliceContext, localOnly: true }), /Drafts are not published/);

            const past = await call('PATCH', '/publishing/queue/' + draft.json.item.id, { cookie: alice, body: { scheduledFor: new Date(Date.now() - 5 * HOUR).toISOString() } });
            assert.strictEqual(past.status, 400, 'a past time would publish without warning');
            const tooLong = await call('PATCH', '/publishing/queue/' + draft.json.item.id, { cookie: alice, body: { content: 'x'.repeat(3001) } });
            assert.strictEqual(tooLong.status, 400);

            const tooMany = await call('POST', '/publishing/schedules', {
                cookie: alice,
                body: { platform: 'linkedin', accountId: 'account_alice', postsPerWeek: 11, preferredHour: 9, categories: ['niche'], cadence: 'daily' }
            });
            assert.strictEqual(tooMany.status, 400, 'the database allows at most 10 posts a week');
        });

        await runTest('safety: the Telegram webhook refuses calls without the secret', async () => {
            const forged = await call('POST', '/api/telegram/webhook', { body: { callback_query: { id: '1', data: 'qd:queue_x:0', message: { chat: { id: 1 } } } } });
            assert.strictEqual(forged.status, 401);
        });

        await runTest('LinkedIn: a post with an image uploads it first and attaches it; text posts are unchanged', async () => {
            const axios = require('axios');
            const { publishToPlatform } = require('../services/platformPublishers');
            const realPost = axios.post;
            const realPut = axios.put;
            const calls = [];
            axios.post = async (url, body) => {
                calls.push(['post', url, body]);
                if (url.includes('registerUpload')) {
                    return { data: { value: { asset: 'urn:li:digitalmediaAsset:1', uploadMechanism: { 'com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest': { uploadUrl: 'https://upload.example/1' } } } } };
                }
                return { headers: { 'x-restli-id': 'urn:li:share:9' }, data: {} };
            };
            axios.put = async (url, body, options) => { calls.push(['put', url, body.length, options.headers['Content-Type']]); return { data: {} }; };
            try {
                const account = { accessToken: 'token', authorUrn: 'urn:li:person:alice' };
                const withImage = await publishToPlatform('linkedin', account, { content: 'Hi', metadata: { image: { data: PNG_1PX, mimeType: 'image/png', alt: 'A dot' } } });
                assert.strictEqual(withImage.providerId, 'urn:li:share:9');
                assert.strictEqual(calls[0][1].includes('registerUpload'), true);
                assert.deepStrictEqual(calls[1], ['put', 'https://upload.example/1', Buffer.from(PNG_1PX, 'base64').length, 'image/png']);
                const share = calls[2][2].specificContent['com.linkedin.ugc.ShareContent'];
                assert.strictEqual(share.shareMediaCategory, 'IMAGE');
                assert.strictEqual(share.media[0].media, 'urn:li:digitalmediaAsset:1');
                assert.strictEqual(share.media[0].description.text, 'A dot');

                calls.length = 0;
                await publishToPlatform('linkedin', account, { content: 'Just text' });
                assert.strictEqual(calls.length, 1);
                assert.strictEqual(calls[0][2].specificContent['com.linkedin.ugc.ShareContent'].shareMediaCategory, 'NONE');
            } finally {
                axios.post = realPost;
                axios.put = realPut;
            }
        });
    } finally {
        server.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }

    const failed = results.filter((result) => !result.ok).length;
    console.log('\nTotal: ' + results.length + '  |  Passed: ' + (results.length - failed) + '  |  Failed: ' + failed);
    process.exit(failed ? 1 : 0);
})();
