const {
    readState,
    saveSchedule,
    saveQueueItems,
    saveQueueItem,
    updateQueueItemStatus,
    claimQueueItem,
    createId,
    getProfile
} = require('./publishingStore');
const platformPublishers = require('./platformPublishers');
const videoStudio = require('./videoStudio');
const LinkedInPostGenerator = require('../linkedinPostGenerator');
const telegramService = require('./telegramService');
const draftFlow = require('./draftFlow');
const contentSettings = require('../config/contentSettings');
const playbookService = require('./playbookService');

const PENDING_CONTENT_PLACEHOLDER = 'Content will be generated automatically when this scheduled item is published.';
const ROTATING_POST_TYPES = ['service', 'tip', 'motivation', 'ai_tool'];

function startOfDay(date) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    return d;
}

function endOfDay(date) {
    const d = new Date(date);
    d.setHours(23, 59, 59, 999);
    return d;
}

function addDays(date, days) {
    const d = new Date(date);
    d.setDate(d.getDate() + days);
    return d;
}

async function createGeneratorForSchedule(schedule) {
    const generator = new LinkedInPostGenerator();
    generator.setPlatform(schedule.platform);
    await generator.setCompanyInfo(
        schedule.companyName,
        schedule.website,
        schedule.services,
        schedule.industry,
        { skipAiHashtags: true }
    );
    return generator;
}

const newsService = require('./newsService');

// True while a queue item has no post text of its own yet and is waiting for
// its owner to pick one of the day's stories on Telegram.
function needsTelegramChoice(queueItem) {
    return (
        !queueItem.content ||
        queueItem.metadata?.contentStatus === 'pending_verification' ||
        String(queueItem.content).includes('Scheduled news post')
    );
}

function needsQueueContent(queueItem) {
    return (
        !queueItem.content ||
        queueItem.content === PENDING_CONTENT_PLACEHOLDER ||
        queueItem.metadata?.contentStatus === 'pending_generation'
    );
}

async function generateQueueContent(generator, schedule, scheduledFor, category = 'tech') {
    try {
        const cat = newsService.normalizeCategory(category) || 'tech';
        const article = await newsService.getArticleForCategory(cat);
        if (!article) {
            throw new Error(`No recent news for ${cat}`);
        }

        const content = await generator.generateNewsPost(new Date(scheduledFor), cat, article);
        return {
            content,
            metadata: {
                category: cat,
                articleTitle: article.title,
                articleLink: article.link,
                articlePublishedAt: article.publishedAt || null,
                contentStatus: 'generated',
                generatedAt: new Date().toISOString()
            }
        };
    } catch (error) {
        return {
            content: PENDING_CONTENT_PLACEHOLDER,
            metadata: {
                category: category || 'tech',
                contentStatus: 'pending_generation'
            }
        };
    }
}

function formatPublishError(error) {
    const responseData = error.response?.data;

    if (typeof responseData === 'string' && responseData.trim()) {
        return {
            message: responseData,
            status: error.response?.status || null
        };
    }

    if (responseData && typeof responseData === 'object') {
        const parts = [responseData.title, responseData.detail].filter(Boolean);
        return {
            message: parts.length ? parts.join(': ') : JSON.stringify(responseData),
            status: error.response?.status || null
        };
    }

    return {
        message: error.message,
        status: error.response?.status || null
    };
}

// ---------------------------------------------------------------------------
// Time zones.
//
// "10:00" on the schedule form means 10:00 on the clock of the person who
// filled it in, not on the server (which runs in UTC on Vercel). The browser
// sends its IANA zone name (e.g. "Asia/Kolkata") and every slot is built as
// that wall-clock time in that zone, then stored as an absolute instant.
// ---------------------------------------------------------------------------
const SERVER_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

function resolveTimeZone(timeZone) {
    const candidate = String(timeZone || '').trim();
    if (candidate) {
        try {
            new Intl.DateTimeFormat('en-US', { timeZone: candidate });
            return candidate;
        } catch (error) {
            // Unknown zone name: fall through to the server's zone.
        }
    }
    return SERVER_TIME_ZONE;
}

// The calendar date and time shown on a clock in `timeZone` at `instant`.
function wallClockParts(instant, timeZone) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
    }).formatToParts(new Date(instant));
    const get = (type) => Number(parts.find((part) => part.type === type).value);
    return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

// The instant at which a clock in `timeZone` shows the given date and time.
function zonedTimeToUtc(year, month, day, hour, timeZone, minute = 0, second = 0) {
    const asIfUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    const offsetAt = (instant) => {
        const wall = wallClockParts(instant, timeZone);
        return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - instant;
    };
    // Two passes so the result is right on either side of a DST change.
    const firstGuess = asIfUtc - offsetAt(asIfUtc);
    return new Date(asIfUtc - offsetAt(firstGuess));
}

// Accepts "YYYY-MM-DD" (taken as a calendar date in the user's zone) or a
// Date/ISO timestamp (converted to the calendar date in that zone).
function toCalendarDate(value, timeZone) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
    if (match) {
        return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
    }
    const date = value ? new Date(value) : new Date();
    const wall = wallClockParts(Number.isNaN(date.getTime()) ? Date.now() : date.getTime(), timeZone);
    return { year: wall.year, month: wall.month, day: wall.day };
}

function addCalendarDays(calendarDate, days) {
    const shifted = new Date(Date.UTC(calendarDate.year, calendarDate.month - 1, calendarDate.day + days));
    return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function compareCalendarDates(a, b) {
    return Date.UTC(a.year, a.month - 1, a.day) - Date.UTC(b.year, b.month - 1, b.day);
}

// One slot per day at the preferred hour; the 8th-10th posts of a week go
// out four hours later on the first days of that week.
//   options.timeZone  - IANA zone the dates and hour are expressed in
//   options.notBefore - drop slots at or before this instant (used when a
//                       schedule is created, so today's already-passed hour
//                       does not publish the moment the schedule is saved)
function buildScheduleSlots(postsPerWeek, startDate, endDate, preferredHour, options = {}) {
    const timeZone = resolveTimeZone(options.timeZone);
    const notBefore = options.notBefore ? new Date(options.notBefore).getTime() : null;
    const first = toCalendarDate(startDate, timeZone);
    const last = toCalendarDate(endDate, timeZone);
    const slots = [];

    for (let weekStart = first; compareCalendarDates(weekStart, last) <= 0; weekStart = addCalendarDays(weekStart, 7)) {
        for (let i = 0; i < postsPerWeek; i++) {
            const day = addCalendarDays(weekStart, i % 7);
            if (compareCalendarDates(day, last) > 0) {
                continue;
            }

            const hour = preferredHour + (Math.floor(i / 7) * 4);
            const scheduled = zonedTimeToUtc(day.year, day.month, day.day, hour, timeZone);
            if (notBefore !== null && scheduled.getTime() <= notBefore) {
                continue;
            }
            slots.push(scheduled);
        }
    }

    return slots.sort((a, b) => a.getTime() - b.getTime());
}

// Recommended cadence: a few posts a week on chosen weekdays, inside a
// morning window, rather than one every day.
//   options.days       - weekdays to use, 0 = Sunday (first postsPerWeek of them)
//   options.startHour / endHour - the window, on the user's clock
// Times are spread across the window so posts do not all go out on the hour.
function buildCadenceSlots(postsPerWeek, startDate, endDate, options = {}) {
    const timeZone = resolveTimeZone(options.timeZone);
    const notBefore = options.notBefore ? new Date(options.notBefore).getTime() : null;
    const days = (options.days || [2, 3, 4]).slice(0, Math.max(1, postsPerWeek));
    const startHour = Number.isFinite(options.startHour) ? options.startHour : 8;
    const endHour = Number.isFinite(options.endHour) ? options.endHour : startHour + 2;
    const windowMinutes = Math.max(30, (endHour - startHour) * 60);
    const first = toCalendarDate(startDate, timeZone);
    const last = toCalendarDate(endDate, timeZone);
    const slots = [];

    for (let day = first; compareCalendarDates(day, last) <= 0; day = addCalendarDays(day, 1)) {
        const weekday = new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay();
        if (!days.includes(weekday)) continue;

        // 0, 40, 80, 20, 60 ... minutes into the window, stepping by day.
        const offset = (slots.length * 40) % windowMinutes;
        const scheduled = zonedTimeToUtc(day.year, day.month, day.day, startHour + Math.floor(offset / 60), timeZone, offset % 60);
        if (notBefore !== null && scheduled.getTime() <= notBefore) continue;
        slots.push(scheduled);
    }
    return slots;
}

async function generateQueueItemsForSchedule(schedule, options = {}) {
    const slots = schedule.cadence
        ? buildCadenceSlots(schedule.postsPerWeek, schedule.startDate, schedule.endDate, {
            ...schedule.cadence,
            timeZone: schedule.timeZone,
            notBefore: options.notBefore
        })
        : buildScheduleSlots(
            schedule.postsPerWeek,
            schedule.startDate,
            schedule.endDate,
            schedule.preferredHour || 10,
            { timeZone: schedule.timeZone, notBefore: options.notBefore }
        );
    if (!slots.length) {
        return [];
    }

    const categories = Array.isArray(schedule.categories) && schedule.categories.length > 0
        ? schedule.categories
        : ['niche'];
    const mode = schedule.mode || 'rotation';

    const queueItems = [];
    for (let index = 0; index < slots.length; index += 1) {
        const scheduledFor = slots[index];
        const category = mode === 'block' ? categories[0] : categories[index % categories.length];

        queueItems.push({
            id: createId('queue'),
            userId: schedule.userId,
            scheduleId: schedule.id,
            accountId: schedule.accountId,
            platform: schedule.platform,
            status: 'scheduled',
            scheduledFor: scheduledFor.toISOString(),
            createdAt: new Date().toISOString(),
            content: `Scheduled news post [Category: ${category.toUpperCase()}]. Three drafts will be sent to Telegram for approval.`,
            metadata: {
                category,
                contentStatus: 'pending_verification',
                generationMode: mode
            }
        });
    }

    return queueItems;
}

async function generateContentForQueueItem(queueItem, schedule) {
    const generator = await createGeneratorForSchedule(schedule);
    const category = queueItem.metadata?.category || 'tech';
    const generatedItem = await generateQueueContent(
        generator,
        schedule,
        queueItem.scheduledFor,
        category
    );

    queueItem.content = generatedItem.content;
    queueItem.metadata = {
        ...queueItem.metadata,
        ...generatedItem.metadata
    };

    return queueItem;
}

async function hydratePendingQueueItems(queueItems, schedules, context = {}) {
    const pendingItems = (queueItems || []).filter((item) =>
        item.platform === 'linkedin' && needsQueueContent(item)
    );

    if (!pendingItems.length) {
        return queueItems;
    }

    const schedulesById = new Map((schedules || []).map((schedule) => [schedule.id, schedule]));
    const pendingBySchedule = new Map();

    for (const item of pendingItems) {
        const collection = pendingBySchedule.get(item.scheduleId) || [];
        collection.push(item);
        pendingBySchedule.set(item.scheduleId, collection);
    }

    for (const [scheduleId, items] of pendingBySchedule.entries()) {
        const schedule = schedulesById.get(scheduleId);
        if (!schedule) {
            continue;
        }

        const generator = await createGeneratorForSchedule(schedule);

        for (let index = 0; index < items.length; index += 1) {
            const item = items[index];
            const category = item.metadata?.category || 'tech';
            const generated = await generateQueueContent(
                generator,
                schedule,
                item.scheduledFor,
                category
            );

            item.content = generated.content;
            item.metadata = {
                ...(item.metadata || {}),
                ...generated.metadata
            };
            item.updatedAt = new Date().toISOString();
            await saveQueueItem(item, context);
        }
    }

    return queueItems;
}

async function createScheduleAndQueue(payload, context = {}) {
    if (payload.platform !== 'linkedin') {
        throw new Error('Only linkedin schedules are supported.');
    }

    // For local auth (localStorage) there is no server-side userId — use the account owner info
    const userId = String(context.userId || '').trim() || 'local';

    const state = await readState(context);
    const account = state.accounts.find((item) => item.id === payload.accountId);
    if (!account) {
        throw new Error('Connected account not found. Connect your LinkedIn account first.');
    }

    if (account.platform !== payload.platform) {
        throw new Error('Selected account does not match the chosen publishing platform.');
    }

    // Dates and the preferred hour are in the user's own time zone.
    const timeZone = resolveTimeZone(payload.timeZone);
    const firstDay = toCalendarDate(payload.startDate || new Date(), timeZone);
    const lastDay = payload.endDate ? toCalendarDate(payload.endDate, timeZone) : addCalendarDays(firstDay, 27);

    if (compareCalendarDates(lastDay, firstDay) < 0) {
        throw new Error('End date must be on or after the start date.');
    }

    const normalizedStartDate = zonedTimeToUtc(firstDay.year, firstDay.month, firstDay.day, 0, timeZone);
    const normalizedEndDate = zonedTimeToUtc(lastDay.year, lastDay.month, lastDay.day, 23, timeZone, 59, 59);

    const categories = (Array.isArray(payload.categories) ? payload.categories : [])
        .map((category) => newsService.normalizeCategory(category))
        .filter(Boolean)
        .slice(0, 14);

    const schedule = {
        id: createId('schedule'),
        userId,
        platform: payload.platform,
        accountId: payload.accountId,
        companyName: payload.companyName || account.displayName || 'My Company',
        website: payload.website || '',
        industry: payload.industry || 'General',
        services: payload.services || [],
        countryCode: payload.countryCode || 'IN',
        mode: payload.mode === 'block' ? 'block' : 'rotation',
        categories: categories.length > 0 ? categories : ['niche'],
        postsPerWeek: payload.postsPerWeek,
        preferredHour: payload.preferredHour || 10,
        startDate: normalizedStartDate.toISOString(),
        endDate: normalizedEndDate.toISOString(),
        active: true,
        createdAt: new Date().toISOString()
    };

    // Slots are built from the calendar dates in the user's zone, and any
    // slot that has already passed today is skipped instead of firing the
    // moment the schedule is saved.
    // "recommended" cadence: a few mornings a week. The days and window come
    // from the Research Playbook when it has them, otherwise from settings.
    let cadence = null;
    if (payload.cadence === 'recommended') {
        const settings = contentSettings.get();
        const playbook = await playbookService.getPlaybook();
        const window = (playbook.posting_windows || [])[0];
        const windowDays = window?.days?.length ? window.days : [];
        // Playbook days first, then the configured ones as extras.
        const days = [...new Set([...windowDays, ...settings.postingDays])];
        cadence = {
            days,
            startHour: window ? window.start_hour : settings.windowStartHour,
            endHour: window ? window.end_hour : settings.windowEndHour
        };
        schedule.postsPerWeek = Math.min(Number(schedule.postsPerWeek) || settings.postsPerWeek, days.length);
        schedule.preferredHour = cadence.startHour;
    }

    const queueItems = await generateQueueItemsForSchedule({
        ...schedule,
        cadence,
        timeZone,
        startDate: `${firstDay.year}-${String(firstDay.month).padStart(2, '0')}-${String(firstDay.day).padStart(2, '0')}`,
        endDate: `${lastDay.year}-${String(lastDay.month).padStart(2, '0')}-${String(lastDay.day).padStart(2, '0')}`
    }, { notBefore: new Date() });

    if (!queueItems.length) {
        throw new Error('That date range has no upcoming posting times. Pick a later end date.');
    }

    await saveSchedule(schedule, context);
    await saveQueueItems(queueItems, context);

    return { schedule, queueItems };
}

// Largest video sent to LinkedIn; anything bigger goes out as text only.
const MAX_VIDEO_BYTES = 150 * 1024 * 1024;
const MAX_VIDEO_ATTEMPTS = 3;

// For a post that was approved while Video Studio makes its video. Returns
// true while the post must keep waiting, false when it can be published now
// (with the video attached, or as text only when the video failed or took too
// long). Works in steps, one run after another, and records progress on
// queueItem.metadata so each step fits in a short serverless run:
//   1. ask Video Studio whether the video is finished
//   2. send the finished video to LinkedIn
//   3. wait until LinkedIn has processed it
async function prepareVideo(queueItem, account, now = Date.now()) {
    const studio = queueItem.metadata?.videoStudio;
    if (!studio || studio.status !== 'sent' || !studio.runId || studio.outcome) {
        return false;
    }

    const metadata = { ...queueItem.metadata, videoStudio: { ...studio } };
    const video = { ...(metadata.video || {}) };
    metadata.video = video;
    queueItem.metadata = metadata;

    const textOnly = (note) => {
        metadata.videoStudio.outcome = 'text_only';
        metadata.videoStudio.note = String(note || '').slice(0, 200);
        delete metadata.video;
        return false;
    };

    if (studio.waitUntil && now > new Date(studio.waitUntil).getTime()) {
        return textOnly('the video was not ready in time');
    }

    try {
        if (!video.url) {
            const run = await videoStudio.checkRun(studio.runId);
            if (run.state === 'failed') {
                return textOnly(run.error || 'the video could not be made');
            }
            if (run.state !== 'ready') {
                return true;
            }
            Object.assign(video, run.video);
            if (Number(video.size) > MAX_VIDEO_BYTES) {
                return textOnly('the video file is too large for LinkedIn');
            }
        }

        if (!video.asset) {
            video.asset = await platformPublishers.uploadLinkedInVideo(account, video);
            // LinkedIn needs a moment to process it; checked on the next run.
            return true;
        }

        const status = await platformPublishers.linkedInAssetStatus(account, video.asset);
        if (status === 'AVAILABLE') {
            video.ready = true;
            metadata.videoStudio.outcome = 'attached';
            return false;
        }
        if (status === 'FAILED') {
            return textOnly('LinkedIn could not process the video');
        }
        return true;
    } catch (error) {
        video.attempts = (Number(video.attempts) || 0) + 1;
        video.lastError = String(error.response?.data?.message || error.message).slice(0, 200);
        if (video.attempts >= MAX_VIDEO_ATTEMPTS) {
            return textOnly(`the video could not be sent to LinkedIn (${video.lastError})`);
        }
        return true;
    }
}

// After a held post went out: adds the first-comment link and tells the user
// on Telegram how it was published. The post is already live, so nothing in
// here may fail the publish.
async function afterHeldPublish(queueItem, account) {
    const metadata = queueItem.metadata || {};
    const outcome = metadata.videoStudio?.outcome;
    if (!outcome) {
        return;
    }

    let linkNote = '';
    if (metadata.linkMode === 'first_comment' && metadata.articleLink && !metadata.linkComment) {
        try {
            await platformPublishers.commentOnLinkedInPost(account, queueItem.providerId, metadata.articleLink);
            metadata.linkComment = 'posted';
        } catch (error) {
            metadata.linkComment = 'failed';
            metadata.linkCommentError = String(error.response?.data?.message || error.message).slice(0, 200);
            linkNote = ` The link could not be added as the first comment automatically. Add it yourself: ${metadata.articleLink}`;
        }
    }

    if (metadata.telegramChatId) {
        const text = outcome === 'attached'
            ? 'PostCraft AI: your approved post is now on LinkedIn, with its video.'
            : `PostCraft AI: your approved post is now on LinkedIn as text only, because ${metadata.videoStudio.note || 'the video was not available'}.`;
        try {
            await telegramService.sendMessage(metadata.telegramChatId, text + linkNote);
        } catch (error) {
            console.error('Scheduler: could not send the video notice:', error.message);
        }
    }
}

// When no draft was good enough, the slot stays in the queue and fresh
// stories are looked for again. It is skipped only after several looks (or, on
// a once-a-day cron, after the next day's look also finds nothing). The user
// is never asked to fix it themselves.
const SEARCH_RETRY_MS = 30 * 60 * 1000;
const SEARCH_MAX_ATTEMPTS = 6;
const SEARCH_GIVE_UP_MS = 12 * 60 * 60 * 1000;

// The search record belongs to one slot time: rescheduling the post resets it.
function searchStateFor(queueItem) {
    const search = queueItem.metadata?.draftSearch;
    return search && search.slot === queueItem.scheduledFor ? search : null;
}

async function lookAgainLater(queueItem, prepared, chatId, context) {
    const now = Date.now();
    const previous = searchStateFor(queueItem);
    const search = {
        slot: queueItem.scheduledFor,
        attempts: (previous?.attempts || 0) + 1,
        firstTriedAt: previous?.firstTriedAt || new Date(now).toISOString(),
        nextTryAt: new Date(now + SEARCH_RETRY_MS).toISOString(),
        triedLinks: [...new Set([...(queueItem.metadata?.draftSearch?.triedLinks || []), ...(prepared.triedLinks || [])])],
        lastReason: prepared.reason
    };
    const giveUp = search.attempts >= SEARCH_MAX_ATTEMPTS || now - new Date(search.firstTriedAt).getTime() >= SEARCH_GIVE_UP_MS;
    console.log(`📡 [Scheduler] No drafts for ${queueItem.id} (look ${search.attempts}): ${prepared.reason}`);

    queueItem.metadata = { ...(queueItem.metadata || {}), draftSearch: search };
    queueItem.status = giveUp ? 'failed' : 'scheduled';
    queueItem.error = giveUp ? 'Skipped: no story was strong enough for this slot.' : null;
    queueItem.updatedAt = new Date(now).toISOString();
    if (giveUp) delete queueItem.metadata.draftSearch;
    await saveQueueItem(queueItem, context);

    // One message when the wait starts and one if the slot is skipped.
    if (giveUp) {
        await telegramService.sendMessage(chatId, 'PostCraft AI: I could not find a story strong enough for this slot, so I skipped it rather than send you a weak draft. Your next post goes ahead as planned.');
    } else if (search.attempts === 1) {
        await telegramService.sendMessage(chatId, 'PostCraft AI: still looking for a story worth posting. I will send the drafts here as soon as I have good ones.');
    }
}

async function publishQueueItem(queueItemId, context = {}) {
    // Always read from the full state so we can find items regardless of user scope.
    const effectiveContext = context.scope === 'all' || context.localOnly ? context : { scope: 'all' };
    const state = await readState(effectiveContext);
    const queueItem = state.queue.find((item) => item.id === queueItemId);

    if (!queueItem) {
        throw new Error('Queue item not found.');
    }

    if (queueItem.platform !== 'linkedin') {
        throw new Error('Only linkedin queue items can be published.');
    }

    const account = state.accounts.find((item) => item.id === queueItem.accountId);
    if (!account) {
        throw new Error('Connected account not found for this queue item.');
    }

    const schedule = state.schedules.find((item) => item.id === queueItem.scheduleId);
    if (!schedule) {
        throw new Error('Publishing schedule not found for this queue item.');
    }

    if (queueItem.status === 'published') {
        return queueItem;
    }

    if (queueItem.status === 'pending_confirmation') {
        // A confirmation message is already out on Telegram for this item —
        // don't send a second one just because someone clicked "Publish"
        // again in the UI while waiting on a reply.
        return queueItem;
    }

    // Drafts are stored as "failed" with isDraft set; they are never sent.
    if (queueItem.metadata?.isDraft) {
        throw new Error('Drafts are not published. Add the draft to the queue first.');
    }
    if (queueItem.status === 'publishing') {
        throw new Error('This post is already being published.');
    }

    // Claim the post: only one trigger (cron, Publish now, a retry) wins.
    queueItem.status = 'publishing';
    queueItem.updatedAt = new Date().toISOString();
    const claimed = await claimQueueItem(queueItem.id, ['scheduled', 'failed'], {
        status: queueItem.status,
        updatedAt: queueItem.updatedAt
    }, effectiveContext);
    if (!claimed) {
        throw new Error('This post was changed or removed just as publishing started.');
    }

    try {
        if (needsTelegramChoice(queueItem)) {
            const profile = await getProfile(queueItem.userId);

            if (!profile?.telegramChatId) {
                // Don't leave this silently retrying forever — without a
                // linked Telegram chat there's no one to confirm with, so
                // fail it clearly instead of re-triggering every 30s.
                queueItem.status = 'failed';
                queueItem.error = 'No Telegram chat linked. Link Telegram from the Publishing Hub to enable confirmations.';
                queueItem.updatedAt = new Date().toISOString();
                await saveQueueItem(queueItem, effectiveContext);
                return queueItem;
            }

            console.log(`📡 [Scheduler] Sending Telegram confirmation to user ${queueItem.userId} for queue item ${queueItem.id}...`);

            // Pick stories for the niche, write three scored drafts and send
            // them for approval. Nothing is published from here.
            const prepared = await draftFlow.prepareDrafts({ queueItem, state });

            if (!prepared.drafts.length) {
                // Better to post nothing than a weak or off-topic story, but
                // look again later before giving up on the slot.
                await lookAgainLater(queueItem, prepared, profile.telegramChatId, effectiveContext);
                return queueItem;
            }

            const previousMetadata = { ...(queueItem.metadata || {}) };
            delete previousMetadata.draftSearch;
            queueItem.metadata = {
                ...previousMetadata,
                drafts: prepared.drafts,
                stories: prepared.stories,
                linkMode: prepared.linkMode,
                playbookVersion: prepared.playbookVersion,
                telegramChatId: profile.telegramChatId,
                verificationSentAt: new Date().toISOString(),
                // Ties the Telegram buttons to this set of drafts, so a button
                // from an older message cannot approve a replaced draft.
                draftSetId: Math.random().toString(36).slice(2, 8)
            };

            const delivered = await telegramService.sendDraftOptions(profile.telegramChatId, queueItem, schedule, prepared);
            if (!delivered) {
                // Nothing reached the user, so there is nothing to wait for.
                queueItem.status = 'failed';
                queueItem.error = 'The Telegram message could not be delivered. Open the bot chat, press Start, then use Publish Now to try again.';
                queueItem.updatedAt = new Date().toISOString();
                await saveQueueItem(queueItem, effectiveContext);
                return queueItem;
            }

            // pending_confirmation is its own status, distinct from
            // 'scheduled': publishDueQueueItems only looks at 'scheduled', so
            // the drafts are not regenerated and resent on every tick while
            // the user decides.
            queueItem.status = 'pending_confirmation';
            queueItem.updatedAt = new Date().toISOString();
            await saveQueueItem(queueItem, effectiveContext);
            return queueItem;
        }

        if (contentSettings.get().dryRun) {
            queueItem.status = 'failed';
            queueItem.error = 'Dry run: this post was NOT published.';
            queueItem.updatedAt = new Date().toISOString();
            await saveQueueItem(queueItem, effectiveContext);
            return queueItem;
        }

        // An approved post whose video is still being made waits here; it is
        // looked at again on the next run.
        if (await prepareVideo(queueItem, account)) {
            queueItem.status = 'scheduled';
            queueItem.updatedAt = new Date().toISOString();
            await saveQueueItem(queueItem, effectiveContext);
            return queueItem;
        }

        // Recorded before LinkedIn is called: if this run is cut off after
        // LinkedIn accepted the post, the stuck-post recovery below marks it
        // for checking instead of sending it a second time.
        queueItem.metadata = { ...(queueItem.metadata || {}), publishAttemptAt: new Date().toISOString() };
        await updateQueueItemStatus(queueItem.id, { metadata: queueItem.metadata, updatedAt: new Date().toISOString() }, effectiveContext);

        const result = await platformPublishers.publishToPlatform(queueItem.platform, account, queueItem);
        queueItem.status = 'published';
        queueItem.publishedAt = new Date().toISOString();
        queueItem.providerId = result.providerId;
        queueItem.providerResponse = result.providerResponse;
        queueItem.error = null;
        queueItem.errorStatus = null;
        await afterHeldPublish(queueItem, account);
    } catch (error) {
        const publishError = formatPublishError(error);
        queueItem.status = 'failed';
        queueItem.error = publishError.message;
        queueItem.errorStatus = publishError.status;
    }

    queueItem.updatedAt = new Date().toISOString();
    // A post that went out must be recorded; one retry covers a brief
    // database hiccup.
    try {
        await saveQueueItem(queueItem, effectiveContext);
    } catch (error) {
        await saveQueueItem(queueItem, effectiveContext);
    }
    return queueItem;
}

const APPROVAL_EXPIRY_MS = 48 * 60 * 60 * 1000;

async function publishDueQueueItems(options = {}, context = {}) {
    const limit = Number(options.limit || 20);
    const now = options.now ? new Date(options.now) : new Date();
    const effectiveContext = resolveSchedulerContext(context);
    const state = await readState(effectiveContext);

    // Where the automatic check only runs once a day (Vercel Hobby cron),
    // posts that still need a Telegram choice are sent for approval up to
    // `confirmationLookaheadMs` early, so the day's options arrive in the
    // morning and each post goes out when its option is tapped. Posts whose
    // text is already written are never published early.
    const lookaheadMs = Math.max(0, Number(options.confirmationLookaheadMs || 0));
    const isDue = (item) => {
        const scheduledTime = new Date(item.scheduledFor).getTime();
        if (scheduledTime <= now.getTime()) {
            return true;
        }
        return lookaheadMs > 0 && needsTelegramChoice(item) && scheduledTime <= now.getTime() + lookaheadMs;
    };

    // A post left in "publishing" (the function was stopped mid-draft) goes
    // back in line once it has been stuck for ten minutes.
    const staleBefore = now.getTime() - 10 * 60 * 1000;
    for (const item of state.queue) {
        if (item.platform === 'linkedin' && item.status === 'publishing' &&
            new Date(item.updatedAt || item.createdAt || 0).getTime() < staleBefore) {
            const patch = { updatedAt: new Date().toISOString() };
            if (item.metadata?.publishAttemptAt && !item.providerId) {
                // LinkedIn may already have the post: do not send it again.
                patch.status = 'failed';
                patch.error = 'Publishing was interrupted. Check your LinkedIn profile before trying again.';
            } else {
                patch.status = 'scheduled';
            }
            await claimQueueItem(item.id, ['publishing'], patch, effectiveContext);
        }
    }

    // A post still waiting for a Telegram choice two days after its time is
    // closed, so old approvals do not pile up. Nothing is published.
    const expireBefore = now.getTime() - APPROVAL_EXPIRY_MS;
    for (const item of state.queue) {
        if (item.platform === 'linkedin' && item.status === 'pending_confirmation' &&
            new Date(item.scheduledFor).getTime() < expireBefore) {
            item.status = 'failed';
            item.error = 'Expired: no draft was approved on Telegram within 48 hours.';
            item.updatedAt = new Date().toISOString();
            await saveQueueItem(item, effectiveContext);
        }
    }

    const dueItems = state.queue
        .filter((item) =>
            item.platform === 'linkedin' &&
            item.status === 'scheduled' &&
            isDue(item) &&
            // Waiting before the next look for a good story.
            !(new Date(searchStateFor(item)?.nextTryAt || 0).getTime() > now.getTime())
        )
        .sort((a, b) => new Date(a.scheduledFor).getTime() - new Date(b.scheduledFor).getTime())
        .slice(0, limit);

    const items = [];
    for (const item of dueItems) {
        try {
            items.push(await publishQueueItem(item.id, effectiveContext));
        } catch (error) {
            console.error(`Scheduler: could not publish ${item.id}:`, error.message);
            items.push({ ...item, status: 'failed', error: error.message });
        }
    }

    return {
        processedCount: items.length,
        publishedCount: items.filter((entry) => entry.status === 'published').length,
        failedCount: items.filter((entry) => entry.status === 'failed').length,
        items
    };
}

function resolveSchedulerContext(context = {}) {
    if (context.scope === 'all') {
        return context;
    }

    if (context.userId) {
        return context;
    }

    return { scope: 'all' };
}

let schedulerStarted = false;
let isSchedulerPublishing = false;

function startScheduler() {
    if (schedulerStarted) {
        return;
    }

    schedulerStarted = true;
    setInterval(async () => {
        if (isSchedulerPublishing) {
            return;
        }

        isSchedulerPublishing = true;
        try {
            await publishDueQueueItems({}, { scope: 'all' });
        } catch (error) {
            console.error('Scheduler error:', error.message);
        } finally {
            isSchedulerPublishing = false;
        }
    }, 30000);
}

module.exports = {
    createScheduleAndQueue,
    generateQueueItemsForSchedule,
    generateContentForQueueItem,
    hydratePendingQueueItems,
    publishQueueItem,
    publishDueQueueItems,
    startScheduler,
    buildScheduleSlots,
    buildCadenceSlots,
    zonedTimeToUtc,
    needsTelegramChoice,
    prepareVideo
};
