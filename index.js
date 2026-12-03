require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cookie = require('cookie');
const LinkedInPostGenerator = require('./linkedinPostGenerator');
const { readState, writeState, createId, upsertProfile, getProfile, createTelegramLinkCode, unlinkTelegramChat, updateQueueItem, saveQueueItem, saveSchedule, saveAccount, deleteQueueItems, deleteSchedule, listProfilesWithTelegram } = require('./services/publishingStore');
const { createScheduleAndQueue, publishQueueItem, publishDueQueueItems, startScheduler } = require('./services/schedulerService');
const newsService = require('./services/newsService');
const storyScorer = require('./services/storyScorer');
const telegramService = require('./services/telegramService');
const playbookService = require('./services/playbookService');
const contentSettings = require('./config/contentSettings');
const {
    getLinkedInOAuthConfig,
    isLinkedInOAuthConfigured,
    createOAuthStateToken,
    verifyOAuthStateToken,
    fetchLinkedInUserInfo,
    upsertLinkedInOAuthAccount,
    createSessionToken,
    verifySessionToken,
    SESSION_MAX_AGE_MS
} = require('./services/oauthService');

const app = express();
const port = process.env.PORT || 3000;
const SESSION_COOKIE_NAME = 'postcraft_session';
const isProduction = process.env.NODE_ENV === 'production';
// Vercel (serverless) vs a long-running local process.
const isVercel = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);

// ---------------------------------------------------------------------------
// "Sign in with LinkedIn" IS the login here — there's no separate email/
// password step. What makes this safe for multiple people to use at once:
//
// 1. /auth/linkedin/start generates a signed, single-use state token before
//    sending the browser to LinkedIn (see oauthService.createOAuthStateToken).
// 2. LinkedIn authenticates the person and sends them back with that same
//    state. /auth/linkedin/callback verifies the signature (proves the
//    request really is a reply to the one we sent, not a forged one) and
//    exchanges the code for a LinkedIn profile.
// 3. Only THEN do we mint our own session token — signed with a server-only
//    secret — and set it as an httpOnly cookie scoped to that one browser.
//
// A person in a different Chrome profile / different browser / incognito
// window has no cookie, so requireAuth below rejects them and the frontend
// sends them to sign in with their own LinkedIn account. Nothing here is
// ever trusted just because the client claims it — every request re-verifies
// the cookie's signature server-side.
// ---------------------------------------------------------------------------
function setSessionCookie(res, token) {
    res.setHeader('Set-Cookie', cookie.serialize(SESSION_COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction,
        maxAge: Math.floor(SESSION_MAX_AGE_MS / 1000),
        path: '/'
    }));
}

function clearSessionCookie(res) {
    res.setHeader('Set-Cookie', cookie.serialize(SESSION_COOKIE_NAME, '', {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction,
        maxAge: 0,
        path: '/'
    }));
}

function getSessionFromRequest(req) {
    const cookies = cookie.parse(req.headers.cookie || '');
    const token = cookies[SESSION_COOKIE_NAME];
    if (!token) {
        return null;
    }
    const config = getLinkedInOAuthConfig();
    return verifySessionToken(token, config);
}

function requireAuth(req, res, next) {
    const session = getSessionFromRequest(req);
    if (!session) {
        return res.status(401).json({ success: false, error: 'Sign in required.' });
    }
    req.user = { id: session.userId, email: session.email, displayName: session.displayName };
    req.userContext = { userId: session.userId };
    next();
}

// Image bytes stay on the server: lists and responses carry only a marker,
// and the picture itself is fetched from /publishing/queue/:id/image.
function withoutImageData(item) {
    const image = item?.metadata?.image;
    if (!image || !image.data) {
        return item;
    }
    const { data, ...rest } = image;
    return { ...item, metadata: { ...item.metadata, image: { ...rest, hasImage: true } } };
}

const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

// Checks an image sent by the composer: JPEG or PNG, at most 3 MB, and the
// bytes really are that kind of file. Returns { image } or { error }.
function parseComposerImage(input) {
    if (!input) {
        return { image: null };
    }
    const mimeType = String(input.mimeType || '').toLowerCase();
    if (!['image/jpeg', 'image/png'].includes(mimeType)) {
        return { error: 'Images must be JPEG or PNG.' };
    }
    const data = String(input.data || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
        return { error: 'The image could not be read.' };
    }
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) {
        return { error: 'Images must be 3 MB or smaller.' };
    }
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isPng = bytes.subarray(0, 4).toString('hex') === '89504e47';
    if ((mimeType === 'image/jpeg' && !isJpeg) || (mimeType === 'image/png' && !isPng)) {
        return { error: 'The file is not a valid JPEG or PNG image.' };
    }
    return { image: { data, mimeType, alt: String(input.alt || '').trim().slice(0, 200), bytes: bytes.length } };
}

function filterLinkedInState(state) {
    const linkedInAccounts = (state.accounts || []).filter((item) => item.platform === 'linkedin');
    const linkedInAccountIds = new Set(linkedInAccounts.map((item) => item.id));
    const linkedInSchedules = (state.schedules || []).filter((item) =>
        item.platform === 'linkedin' && linkedInAccountIds.has(item.accountId)
    );
    const linkedInScheduleIds = new Set(linkedInSchedules.map((item) => item.id));
    const linkedInQueue = (state.queue || []).filter((item) =>
        item.platform === 'linkedin' &&
        linkedInAccountIds.has(item.accountId) &&
        linkedInScheduleIds.has(item.scheduleId)
    ).map(withoutImageData);

    return {
        accounts: linkedInAccounts,
        schedules: linkedInSchedules,
        queue: linkedInQueue
    };
}

const path = require('path');

// Middleware
app.use(cors());
// Room for one compressed image from the composer (images are capped at 3 MB).
app.use(express.json({ limit: '4.5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Initialize generator
const generator = new LinkedInPostGenerator();

// Routes
app.get('/api', (req, res) => {
    res.json({
        message: 'LinkedIn Post Generator API',
        endpoints: {
            '/generate': 'POST - Generate LinkedIn post calendar with RSS news categories',
            '/publishing/accounts': 'GET/POST - Manage connected publishing accounts',
            '/publishing/schedules': 'GET/POST - Manage weekly publishing schedules',
            '/publishing/queue': 'GET - View scheduled and published queue items',
            '/publishing/providers': 'GET - View publishing provider configuration status',
            '/auth/linkedin/start': 'GET - Start LinkedIn OAuth login',
            '/auth/linkedin/callback': 'GET - Complete LinkedIn OAuth login',
            '/telegram/status': 'GET - View Telegram verification bot status',
            '/telegram/send-verification': 'POST - Send top 3 news options to Telegram bot'
        }
    });
});

// Every /publishing/* route needs a verified signed-in user EXCEPT /providers,
// which just reports whether LinkedIn OAuth is configured on this server (no
// user data involved, and the sign-in page needs to be able to check it
// before the person has signed in).
app.use('/publishing', (req, res, next) => {
    if (req.path === '/providers') {
        return next();
    }
    return requireAuth(req, res, next);
});

// Clear the signed-in user's own session data (wipes just their bucket)
app.post('/session/clear', requireAuth, async (req, res) => {
    try {
        await writeState({ accounts: [], schedules: [], queue: [] }, { ...req.userContext, localOnly: true });
        res.json({ success: true, message: 'Your session data was cleared.' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/publishing/overview', async (req, res) => {
    try {
        const state = await readState(req.userContext);
        res.json({ success: true, ...filterLinkedInState(state) });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to load publishing overview' });
    }
});

app.get('/publishing/accounts', async (req, res) => {
    try {
        const state = await readState(req.userContext);
        res.json({ success: true, accounts: filterLinkedInState(state).accounts });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to load accounts' });
    }
});

app.get('/publishing/providers', (req, res) => {
    const linkedInConfig = getLinkedInOAuthConfig();
    res.json({
        success: true,
        providers: {
            linkedin: {
                oauthConfigured: isLinkedInOAuthConfigured(),
                redirectUri: linkedInConfig.redirectUri,
                scope: linkedInConfig.scope
            }
        }
    });
});

app.post('/publishing/accounts', async (req, res) => {
    try {
        const {
            platform,
            displayName,
            accessToken,
            authorUrn
        } = req.body;

        if (!platform || !displayName || !accessToken) {
            return res.status(400).json({ success: false, error: 'platform, displayName, and accessToken are required' });
        }

        if (platform !== 'linkedin') {
            return res.status(400).json({ success: false, error: 'Only linkedin accounts are supported.' });
        }

        const account = {
            id: createId('account'),
            platform,
            displayName,
            accessToken,
            authorUrn: authorUrn || '',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            status: 'connected'
        };

        // Saves this one row. Rewriting the whole state from an older read
        // could undo a post the scheduler just published, or drop new posts.
        await saveAccount({ ...account, userId: req.userContext.userId }, req.userContext);
        res.json({ success: true, account: { ...account, accessToken: undefined } });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to save account', details: error.message });
    }
});

app.get('/auth/linkedin/start', (req, res) => {
    try {
        if (!isLinkedInOAuthConfigured()) {
            return res.status(500).send('LinkedIn OAuth is not configured on this server.');
        }

        const config = getLinkedInOAuthConfig();
        const returnTo = String(req.query.next || '').trim() === 'publisher' ? '/publisher.html' : '/auth.html';

        // Note: no app userId goes into the state here — LinkedIn OAuth IS
        // the sign-in step now, so there's no user yet until the callback
        // below succeeds and mints a session.
        const state = createOAuthStateToken(config, { returnTo });

        const authUrl = new URL('https://www.linkedin.com/oauth/v2/authorization');
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', config.clientId);
        authUrl.searchParams.set('redirect_uri', config.redirectUri);
        authUrl.searchParams.set('state', state);
        authUrl.searchParams.set('scope', config.scope);

        // force=1 makes LinkedIn show the account picker again instead of
        // silently reusing whatever LinkedIn session is cached in this
        // browser — needed to let someone switch which LinkedIn account they
        // sign in with, on the same machine.
        if (req.query.force === '1') {
            authUrl.searchParams.set('prompt', 'login');
        }

        res.redirect(authUrl.toString());
    } catch (error) {
        res.status(500).send(`Failed to start LinkedIn OAuth: ${error.message}`);
    }
});

app.get('/auth/linkedin/callback', async (req, res) => {
    const {
        code,
        state,
        error,
        error_description: errorDescription
    } = req.query;

    const config = getLinkedInOAuthConfig();
    const verifiedState = verifyOAuthStateToken(state, config);
    const returnTo = verifiedState?.returnTo && String(verifiedState.returnTo).startsWith('/')
        ? verifiedState.returnTo
        : '/auth.html';

    if (error) {
        return res.redirect(`${returnTo}?linkedin=${encodeURIComponent(error)}&message=${encodeURIComponent(errorDescription || 'LinkedIn authorization failed')}`);
    }

    // verifiedState is null if the signature doesn't match (forged/tampered
    // state) or it's older than 10 minutes — either way, reject it.
    if (!code || !verifiedState) {
        return res.redirect(`${returnTo}?linkedin=invalid_state`);
    }

    try {
        const tokenParams = new URLSearchParams();
        tokenParams.set('grant_type', 'authorization_code');
        tokenParams.set('code', String(code));
        tokenParams.set('redirect_uri', config.redirectUri);
        tokenParams.set('client_id', config.clientId);
        tokenParams.set('client_secret', config.clientSecret);

        const tokenResponse = await axios.post(
            'https://www.linkedin.com/oauth/v2/accessToken',
            tokenParams.toString(),
            {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                }
            }
        );

        const accessToken = tokenResponse.data?.access_token;
        const expiresIn = tokenResponse.data?.expires_in;

        if (!accessToken) {
            throw new Error('LinkedIn token exchange did not return an access token.');
        }

        const profile = await fetchLinkedInUserInfo(accessToken);
        const memberId = profile.sub || '';

        if (!memberId) {
            throw new Error('LinkedIn did not return a member ID for this account.');
        }

        // The LinkedIn member ID IS this person's app identity — it's stable,
        // unique per LinkedIn account, and only reachable by actually
        // completing LinkedIn's own login. Two different LinkedIn accounts
        // always get two different userIds, so their accounts/schedules/
        // queues stay in completely separate rows.
        const account = await upsertLinkedInOAuthAccount({
            accessToken,
            expiresIn,
            profile,
            userContext: { userId: memberId }
        });

        // Registry of every person who has signed in, independent of
        // whatever publishing accounts they have connected. This is what
        // lets the Telegram bot (and anything else) look someone up by
        // their app identity rather than reaching into `accounts`.
        await upsertProfile({
            id: memberId,
            email: account.email || '',
            displayName: account.displayName || 'LinkedIn User',
            profilePicture: account.profilePicture || ''
        });

        const sessionToken = createSessionToken(config, {
            userId: memberId,
            email: account.email || '',
            displayName: account.displayName || 'LinkedIn User',
            linkedinMemberId: memberId
        });
        setSessionCookie(res, sessionToken);

        res.redirect(`${returnTo}?linkedin=connected`);
    } catch (callbackError) {
        console.error('[LinkedIn OAuth Callback Error]:', callbackError.response?.data || callbackError.message);
        const errorMessage = callbackError.response?.data?.error_description || callbackError.response?.data?.error || callbackError.message;
        res.redirect(`${returnTo}?linkedin=failed&message=${encodeURIComponent(errorMessage)}`);
    }
});

// Lets the frontend ask "am I signed in" without needing to store anything
// itself — the cookie is the only source of truth, verified fresh every time.
app.get('/auth/session', (req, res) => {
    const session = getSessionFromRequest(req);
    if (!session) {
        return res.status(401).json({ success: false, error: 'Not signed in.' });
    }
    res.json({
        success: true,
        user: {
            id: session.userId,
            email: session.email,
            displayName: session.displayName
        }
    });
});

app.post('/auth/logout', (req, res) => {
    clearSessionCookie(res);
    res.json({ success: true });
});

app.get('/publishing/schedules', async (req, res) => {
    try {
        const state = await readState(req.userContext);
        res.json({ success: true, schedules: filterLinkedInState(state).schedules });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to load schedules' });
    }
});

app.post('/publishing/schedules', async (req, res) => {
    try {
        const {
            platform,
            accountId,
            postsPerWeek,
            companyName,
            website,
            industry,
            services,
            countryCode,
            preferredHour,
            startDate,
            endDate,
            mode,
            categories,
            timeZone,
            cadence
        } = req.body;

        if (!platform || !accountId || !postsPerWeek) {
            return res.status(400).json({ success: false, error: 'platform, accountId, and postsPerWeek are required' });
        }
        const perWeek = Number(postsPerWeek);
        if (!Number.isInteger(perWeek) || perWeek < 1 || perWeek > 10) {
            return res.status(400).json({ success: false, error: 'Posts per week must be between 1 and 10.' });
        }

        if (platform !== 'linkedin') {
            return res.status(400).json({ success: false, error: 'Only linkedin schedules are supported.' });
        }

        if (startDate && endDate && new Date(endDate) < new Date(startDate)) {
            return res.status(400).json({ success: false, error: 'endDate must be on or after startDate' });
        }

        const normalizedServices = Array.isArray(services)
            ? services
            : String(services || '').split('\n').map((item) => item.trim()).filter(Boolean);

        const result = await createScheduleAndQueue({
            platform,
            accountId,
            postsPerWeek: Number(postsPerWeek),
            companyName,
            website,
            industry,
            services: normalizedServices,
            countryCode,
            preferredHour: Math.min(23, Math.max(0, Number(preferredHour || 10))),
            // Passed as typed ("YYYY-MM-DD"): they are calendar dates in the
            // person's own time zone, which the scheduler resolves.
            startDate: startDate || undefined,
            endDate: endDate || undefined,
            timeZone,
            mode,
            // "recommended" = a few mornings a week; anything else = daily.
            cadence: cadence === 'recommended' ? 'recommended' : 'daily',
            categories: Array.isArray(categories) ? categories : (categories ? [categories] : [])
        }, req.userContext);

        res.json({ success: true, ...result });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to create schedule', details: error.message });
    }
});

// Removes a schedule and every post it put on the calendar.
app.delete('/publishing/schedules/:id', async (req, res) => {
    try {
        const state = await readState(req.userContext);
        if (!state.schedules.some((schedule) => schedule.id === req.params.id)) {
            return res.status(404).json({ success: false, error: 'Schedule not found' });
        }

        const result = await deleteSchedule(req.params.id, req.userContext);
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to delete schedule', details: error.message });
    }
});

app.get('/publishing/queue', async (req, res) => {
    try {
        const state = await readState(req.userContext);
        res.json({ success: true, queue: filterLinkedInState(state).queue });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to load queue' });
    }
});

app.post('/publishing/queue/:id/publish', async (req, res) => {
    try {
        const state = await readState(req.userContext);
        const existingItem = state.queue.find((item) => item.id === req.params.id);
        if (!existingItem) {
            return res.status(404).json({ success: false, error: 'Queue item not found' });
        }

        if (existingItem.platform !== 'linkedin') {
            return res.status(400).json({ success: false, error: 'Only linkedin queue items can be published.' });
        }
        if (existingItem.metadata?.isDraft) {
            return res.status(409).json({ success: false, error: 'Drafts are not published. Add the draft to the queue first.' });
        }
        if (existingItem.status === 'publishing') {
            return res.status(409).json({ success: false, error: 'This post is already being published.' });
        }

        const item = await publishQueueItem(req.params.id, req.userContext);
        // Still "scheduled" after a run means no draft was good enough yet.
        const searching = item.status === 'scheduled' && Boolean(item.metadata?.draftSearch);
        res.json({ success: item.status === 'published', searching, item: withoutImageData(item) });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to publish queue item', details: error.message });
    }
});

// Every queue item belongs to a schedule (the database requires it), so posts
// written in the composer hang off one hidden "manual" schedule per account.
// It never creates posts of its own; the schedules list hides it.
async function ensureManualSchedule(state, account, context) {
    const id = `schedule_manual_${account.id}`;
    const existing = (state.schedules || []).find((entry) => entry.id === id);
    if (existing) {
        return existing;
    }
    const now = new Date();
    const later = new Date(now.getTime() + 10 * 365 * 24 * 60 * 60 * 1000);
    await saveSchedule({
        id,
        userId: context.userId,
        platform: 'linkedin',
        accountId: account.id,
        companyName: '',
        industry: '',
        mode: 'manual',
        categories: [],
        postsPerWeek: 1,
        preferredHour: 9,
        startDate: now.toISOString(),
        endDate: later.toISOString(),
        active: true,
        createdAt: now.toISOString()
    }, context);
    return { id };
}

// ---- Channel settings: posting times, time zone, posting goal -----------
// Like a scheduler's "posting schedule": times for each weekday that the
// Queue fills in order. Stored on the hidden manual schedule (one per
// LinkedIn account) so no database change is needed.
const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];
const DEFAULT_CHANNEL_SETTINGS = {
    timeZone: 'Asia/Kolkata',
    goal: null,
    // Tuesday to Thursday mornings: what the playbook recommends by default.
    slots: { 0: [], 1: [], 2: ['09:00'], 3: ['09:00'], 4: ['09:00'], 5: [], 6: [] },
    daysOff: []
};

function isValidTimeZone(value) {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: value });
        return true;
    } catch (error) {
        return false;
    }
}

// Returns { settings } or { error }.
function cleanChannelSettings(input = {}) {
    const timeZone = String(input.timeZone || DEFAULT_CHANNEL_SETTINGS.timeZone).trim();
    if (!isValidTimeZone(timeZone)) {
        return { error: 'Unknown time zone.' };
    }
    let goal = input.goal;
    if (goal === '' || goal === undefined || goal === null) {
        goal = null;
    } else {
        goal = Number(goal);
        if (!Number.isInteger(goal) || goal < 1 || goal > 50) {
            return { error: 'The posting goal must be between 1 and 50 posts a week.' };
        }
    }
    const slots = {};
    for (const day of WEEKDAYS) {
        const times = Array.isArray(input.slots?.[day]) ? input.slots[day] : [];
        const clean = [...new Set(times.map((time) => String(time).trim()))];
        if (clean.some((time) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) {
            return { error: 'Posting times must look like 09:30.' };
        }
        if (clean.length > 24) {
            return { error: 'At most 24 posting times a day.' };
        }
        slots[day] = clean.sort();
    }
    const daysOff = [...new Set((Array.isArray(input.daysOff) ? input.daysOff : []).map(Number))]
        .filter((day) => WEEKDAYS.includes(day));
    return { settings: { timeZone, goal, slots, daysOff } };
}

function readChannelSettings(state, account) {
    const holder = (state.schedules || []).find((entry) => entry.id === `schedule_manual_${account.id}`);
    const stored = (holder?.categories || []).find((entry) => entry && entry.kind === 'channel-settings');
    if (!stored) {
        return { ...DEFAULT_CHANNEL_SETTINGS, slots: { ...DEFAULT_CHANNEL_SETTINGS.slots } };
    }
    return cleanChannelSettings(stored).settings || DEFAULT_CHANNEL_SETTINGS;
}

app.get('/publishing/settings', async (req, res) => {
    try {
        const state = await readState(req.userContext);
        const account = (state.accounts || []).find((entry) => entry.platform === 'linkedin');
        if (!account) {
            return res.json({ success: true, settings: DEFAULT_CHANNEL_SETTINGS, saved: false });
        }
        res.json({ success: true, settings: readChannelSettings(state, account), saved: true });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Could not load the posting schedule.' });
    }
});

app.put('/publishing/settings', async (req, res) => {
    try {
        const { settings, error } = cleanChannelSettings(req.body || {});
        if (error) {
            return res.status(400).json({ success: false, error });
        }
        const state = await readState(req.userContext);
        const account = (state.accounts || []).find((entry) => entry.platform === 'linkedin');
        if (!account) {
            return res.status(400).json({ success: false, error: 'Connect a LinkedIn account first.' });
        }
        await ensureManualSchedule(state, account, req.userContext);
        const fresh = await readState(req.userContext);
        const holder = fresh.schedules.find((entry) => entry.id === `schedule_manual_${account.id}`);
        await saveSchedule({ ...holder, categories: [{ kind: 'channel-settings', ...settings }] }, req.userContext);
        res.json({ success: true, settings });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Could not save the posting schedule.' });
    }
});

// Tags typed in the composer: up to 10 short labels.
function cleanTags(input) {
    if (!Array.isArray(input)) {
        return [];
    }
    return [...new Set(input.map((tag) => String(tag).trim().replace(/^#/, '').slice(0, 30)).filter(Boolean))].slice(0, 10);
}

// A post written by hand in the composer. It is scheduled like any other
// queue item and published at its time, without a Telegram choice, because
// the text is already final.
app.post('/publishing/queue', async (req, res) => {
    try {
        const content = String(req.body?.content || '').trim();
        // A draft has no time yet; it is kept until scheduled or deleted.
        const isDraft = req.body?.draft === true;
        const when = isDraft ? new Date() : new Date(req.body?.scheduledFor);
        if (!content) {
            return res.status(400).json({ success: false, error: 'Write the post first.' });
        }
        if (content.length > 3000) {
            return res.status(400).json({ success: false, error: 'Posts must be 3000 characters or less.' });
        }
        if (Number.isNaN(when.getTime())) {
            return res.status(400).json({ success: false, error: 'Pick a valid date and time.' });
        }
        if (!isDraft && when.getTime() < Date.now() - 60 * 1000) {
            return res.status(400).json({ success: false, error: 'That time has already passed.' });
        }
        const { image, error: imageError } = parseComposerImage(req.body?.image);
        if (imageError) {
            return res.status(400).json({ success: false, error: imageError });
        }

        const state = await readState(req.userContext);
        const account = (state.accounts || []).find((entry) => entry.platform === 'linkedin');
        if (!account) {
            return res.status(400).json({ success: false, error: 'Connect a LinkedIn account first.' });
        }

        const holder = await ensureManualSchedule(state, account, req.userContext);
        const item = await saveQueueItem({
            id: createId('queue'),
            userId: req.userContext.userId,
            scheduleId: holder.id,
            accountId: account.id,
            platform: 'linkedin',
            // The database only knows a fixed set of statuses, so a draft is
            // stored as "failed" with isDraft set; nothing ever publishes it.
            status: isDraft ? 'failed' : 'scheduled',
            scheduledFor: when.toISOString(),
            createdAt: new Date().toISOString(),
            content,
            metadata: {
                source: 'manual',
                contentStatus: 'generated',
                linkMode: 'none',
                tags: cleanTags(req.body?.tags),
                ...(isDraft ? { isDraft: true } : {}),
                ...(image ? { image } : {})
            }
        }, req.userContext);
        res.status(201).json({ success: true, item: withoutImageData(item) });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to schedule the post' });
    }
});

// Suggests a post draft for a topic the person types. The text is a starting
// point: the person edits it before scheduling, and it is not checked against
// any article.
app.post('/publishing/suggest', async (req, res) => {
    try {
        const topic = String(req.body?.topic || '').trim();
        if (topic.length < 4 || topic.length > 300) {
            return res.status(400).json({ success: false, error: 'Describe the topic in 4 to 300 characters.' });
        }
        generator.setPlatform('linkedin');
        const prompt = `Write one LinkedIn post for an audience of Indian builders, founders and freshers in AI and startups.
Topic from the author: ${topic}

You know ONLY the topic line above. You have not read any article about it.

Rules:
- 600 to 1000 characters. Short paragraphs of one or two sentences.
- Do not add any fact that is not in the topic line: no amounts, dates, names, quotes, features, outcomes or events.
  Where the post needs a fact, write [add fact] in its place.
- Spend most of the post on a clear opinion and what it means for builders, founders or freshers.
- Open with a sharp claim about the topic. Use a number only if the topic line has one.
- End with one concrete takeaway. No hashtags, no emojis.
- Return only the post text.`;
        const raw = String(await generator.generateContentWithAI(prompt) || '').trim();
        // One blank line between short paragraphs, as LinkedIn posts read best.
        // When the model returns one solid block, split it into sentences.
        let paragraphs = raw.split(/\n+/).map((line) => line.trim()).filter(Boolean);
        if (paragraphs.length < 3) {
            paragraphs = paragraphs.flatMap((block) => block.split(/(?<=[.!?])\s+(?=[A-Z0-9"'[])/))
                .map((sentence) => sentence.trim())
                .filter(Boolean);
        }
        const text = paragraphs.join('\n\n');
        res.json({ success: true, text });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Could not write a suggestion right now. Try again in a minute.' });
    }
});

// The picture attached to one of the signed-in person's posts.
app.get('/publishing/queue/:id/image', async (req, res) => {
    try {
        const state = await readState(req.userContext);
        const item = state.queue.find((entry) => entry.id === req.params.id);
        const image = item?.metadata?.image;
        if (!image || !image.data) {
            return res.status(404).json({ success: false, error: 'No image for this post.' });
        }
        res.set('Content-Type', image.mimeType || 'image/jpeg');
        res.set('Cache-Control', 'private, max-age=3600');
        res.send(Buffer.from(image.data, 'base64'));
    } catch (error) {
        res.status(500).json({ success: false, error: 'Could not load the image.' });
    }
});

// Fresh stories from the niche feeds for the Create page. No AI call here:
// scoring and drafting happen in the Telegram flow.
app.get('/publishing/feeds', async (req, res) => {
    try {
        const articles = await newsService.getFreshArticles(newsService.NICHE_CATEGORY, { limit: 20 });
        // The same news from two outlets is listed once.
        // A looser match than the AI pipeline uses: outlets word the same
        // headline very differently (about 0.3 overlap in practice).
        const unique = storyScorer.dedupeStories(articles || [], 0.3).slice(0, 15);
        res.json({
            success: true,
            stories: unique.map((article) => ({
                title: article.title || '',
                link: article.link || '',
                publishedAt: article.publishedAt || null,
                summary: String(article.summary || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 280)
            }))
        });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Could not load news right now.' });
    }
});

app.patch('/publishing/queue/:id', async (req, res) => {
    try {
        const { content, scheduledFor, metrics, tags } = req.body || {};
        const hasContent = typeof content === 'string' && content.trim().length > 0;
        const hasDate = Boolean(scheduledFor);
        const hasMetrics = metrics && typeof metrics === 'object';
        const hasTags = Array.isArray(tags);

        if (!hasContent && !hasDate && !hasMetrics && !hasTags) {
            return res.status(400).json({ success: false, error: 'content, scheduledFor or metrics is required' });
        }

        const state = await readState(req.userContext);
        const item = state.queue.find((q) => q.id === req.params.id);
        if (!item) {
            return res.status(404).json({ success: false, error: 'Queue item not found' });
        }

        const patch = { updatedAt: new Date().toISOString() };

        if (hasContent) {
            if (content.trim().length > 3000) {
                return res.status(400).json({ success: false, error: 'Posts must be 3000 characters or less.' });
            }
            if (item.status === 'publishing') {
                return res.status(409).json({ success: false, error: 'This post is being published right now.' });
            }
            patch.content = content.trim();
            patch.metadata = { ...(item.metadata || {}), contentStatus: 'manually_edited' };
        }

        if (hasDate) {
            if (item.status === 'published' || item.status === 'publishing') {
                return res.status(400).json({ success: false, error: 'A published post cannot be moved.' });
            }
            const when = new Date(scheduledFor);
            if (Number.isNaN(when.getTime())) {
                return res.status(400).json({ success: false, error: 'scheduledFor is not a valid date' });
            }
            // A time in the past would publish at the next check without
            // warning; "Share now" is the way to post immediately.
            if (when.getTime() < Date.now() - 60 * 1000) {
                return res.status(400).json({ success: false, error: 'That time has already passed. Pick a time in the future, or use Share now.' });
            }
            patch.scheduledFor = when.toISOString();
            // Moving a failed or waiting post, or giving a draft a time, puts it
            // in line.
            if (item.status === 'failed' || item.status === 'pending_confirmation') {
                patch.status = 'scheduled';
                patch.error = null;
                patch.errorStatus = null;
            }
            if (item.metadata?.isDraft) {
                const { isDraft, ...rest } = patch.metadata || item.metadata || {};
                patch.metadata = rest;
            }
        }

        if (hasTags) {
            patch.metadata = { ...(patch.metadata || item.metadata || {}), tags: cleanTags(tags) };
        }

        // Results typed in from LinkedIn analytics. Blank means "not known".
        if (hasMetrics) {
            const cleaned = {};
            ['impressions', 'reactions', 'comments', 'saves', 'reposts'].forEach((field) => {
                const value = metrics[field];
                const number = Number(value);
                cleaned[field] = value === '' || value == null || !Number.isFinite(number) || number < 0 ? null : Math.round(number);
            });
            patch.metadata = { ...(patch.metadata || item.metadata || {}), metrics: cleaned, metricsUpdatedAt: new Date().toISOString() };
        }

        await updateQueueItem(item.id, patch, req.userContext);
        res.json({ success: true, item: withoutImageData({ ...item, ...patch }) });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to update queue item', details: error.message });
    }
});

app.delete('/publishing/queue/:id', async (req, res) => {
    try {
        const state = await readState(req.userContext);
        const item = state.queue.find((q) => q.id === req.params.id);
        if (!item) {
            return res.status(404).json({ success: false, error: 'Queue item not found' });
        }
        if (item.status === 'publishing') {
            return res.status(409).json({ success: false, error: 'This post is being published right now.' });
        }

        await deleteQueueItems([item.id], req.userContext);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to delete queue item', details: error.message });
    }
});


// Which structure, opening and link placement work best on this account,
// from the results the user has typed in, and where that disagrees with the
// Research Playbook.
app.get('/publishing/performance', async (req, res) => {
    try {
        const state = await readState(req.userContext);
        const published = state.queue.filter((item) => item.status === 'published');
        const playbook = await playbookService.getPlaybook();
        const learning = playbookService.applyAccountLearning(playbook, published);
        res.json({
            success: true,
            publishedPosts: published.length,
            ...learning.performance,
            flags: learning.flags,
            overrides: learning.overrides
        });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to load performance', details: error.message });
    }
});

app.get('/publishing/playbook', async (req, res) => {
    try {
        const settings = contentSettings.get();
        res.json({
            success: true,
            playbook: await playbookService.getPlaybook(),
            researchConfigured: Boolean(settings.searchApiKey),
            niche: settings.niche,
            dryRun: settings.dryRun
        });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to load the playbook', details: error.message });
    }
});

// Runs the web research now. Shared by the signed-in "refresh" button, the
// weekly cron below and the Telegram /refresh command.
let playbookRefreshRunning = null;

// `onlyUserId`: when someone presses "Research now", only they hear about the
// result. The weekly cron (no user) tells everyone with Telegram linked.
async function runPlaybookRefresh(onlyUserId = null) {
    if (playbookRefreshRunning) {
        return playbookRefreshRunning;
    }
    playbookRefreshRunning = runPlaybookRefreshOnce(onlyUserId)
        .finally(() => { playbookRefreshRunning = null; });
    return playbookRefreshRunning;
}

async function runPlaybookRefreshOnce(onlyUserId) {
    const result = await playbookService.refreshPlaybook({ generator: new LinkedInPostGenerator() });

    // Tell people with Telegram linked what changed (and nothing more).
    if (result.playbook) {
        try {
            const profiles = (await listProfilesWithTelegram())
                .filter((profile) => !onlyUserId || profile.id === onlyUserId);
            for (const profile of profiles) {
                const state = await readState({ userId: profile.id });
                const learning = playbookService.applyAccountLearning(result.playbook, state.queue.filter((item) => item.status === 'published'));
                await telegramService.sendMessage(profile.telegramChatId, telegramService.formatPlaybookUpdate(result, learning.flags), { disable_web_page_preview: true });
            }
        } catch (error) {
            console.error('Could not send the playbook update:', error.message);
        }
    }
    return result;
}

app.post('/publishing/playbook/refresh', async (req, res) => {
    try {
        const result = await runPlaybookRefresh(req.userContext.userId);
        res.json({ success: result.ok, reason: result.reason || '', changes: result.changes || [], playbook: result.playbook || null });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Research failed', details: error.message });
    }
});

app.get('/model-status', requireAuth, (req, res) => {
    try {
        const status = generator.getModelStatus();
        res.json({
            success: true,
            ...status
        });
    } catch (error) {
        res.status(500).json({ error: 'Failed to get model status' });
    }
});

// Reset model failures
app.post('/reset-models', requireAuth, (req, res) => {
    try {
        generator.resetModelFailures();
        res.json({
            success: true,
            message: 'Model failures reset successfully',
            currentModel: generator.getCurrentModel()
        });
    } catch (error) {
        res.status(500).json({ error: 'Failed to reset models' });
    }
});

const improvePostHandler = async (req, res) => {
    try {
        const {
            currentPost,
            userRequest,
            postType,
            holiday,
            postTypeCategory,
            companyInfo
        } = req.body;

        // Validate required fields
        if (!currentPost || !userRequest) {
            return res.status(400).json({
                error: 'currentPost and userRequest are required'
            });
        }

        generator.setPlatform('linkedin');
        const platformName = generator.getPlatformConfig().name;

        // Create improvement prompt
        const improvementPrompt = `You are a professional ${platformName} content expert. A user wants to improve their ${platformName} post.

Current Post:
"${currentPost}"

Post Context:
- Type: ${postType} ${holiday ? `(Holiday: ${holiday})` : `(Category: ${postTypeCategory})`}
- Company: ${companyInfo?.name || 'Unknown'}
- Industry: ${companyInfo?.industry || 'Business'}

User Request: "${userRequest}"

Please provide:
1. A brief explanation of what you'll improve (2-3 sentences)
2. An improved version of the post that addresses their request

Keep the improved post professional, engaging, and suitable for ${platformName}. Maintain the original structure and key information while implementing the requested changes.

Format your response as:
EXPLANATION: [Your explanation here]
IMPROVED_POST: [The improved post here]`;

        // Generate improvement using AI
        const aiResponse = await generator.generateContentWithAI(improvementPrompt);

        if (aiResponse) {
            // Parse the AI response
            const explanationMatch = aiResponse.match(/EXPLANATION:\s*(.*?)(?=IMPROVED_POST:|$)/s);
            const improvedPostMatch = aiResponse.match(/IMPROVED_POST:\s*(.*)/s);

            const explanation = explanationMatch ? explanationMatch[1].trim() : "I've improved your post based on your request.";
            const improvedPost = improvedPostMatch ? improvedPostMatch[1].trim() : aiResponse;

            res.json({
                success: true,
                explanation: explanation,
                improvedPost: improvedPost,
                originalPost: currentPost
            });
        } else {
            throw new Error('AI service unavailable');
        }
    } catch (error) {
        console.error('Error improving post:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to improve post',
            details: error.message
        });
    }
};

// Improve existing post with AI
// Signed-in users only: every call spends AI quota.
app.post('/improve-post', requireAuth, improvePostHandler);

const generateCalendarHandler = async (req, res) => {
    try {
        const {
            startDate,
            endDate,
            mode = 'rotation',
            categories = ['tech', 'science', 'dental'],
            companyName,
            website,
            industry,
            services,
            format = 'json'
        } = req.body;

        // Validate required fields
        if (!startDate || !endDate) {
            return res.status(400).json({
                error: 'startDate and endDate are required'
            });
        }

        // Process services - convert string to array if needed
        let processedServices = services;
        if (typeof services === 'string') {
            processedServices = services.split('\n').filter(s => s.trim()).map(s => s.trim());
        } else if (!Array.isArray(services)) {
            processedServices = [];
        }

        const selectedPlatform = 'linkedin';
        const generator = new LinkedInPostGenerator();
        generator.setPlatform(selectedPlatform);

        // Set company information
        await generator.setCompanyInfo(companyName, website, processedServices, industry);

        // Process category selection mode
        const normalizedMode = mode === 'rotation' ? 'rotation' : 'block';
        const parsedCategories = Array.isArray(categories) ? categories : [categories];

        // Generate calendar
        const calendar = await generator.generateCalendar(startDate, endDate, {
            mode: normalizedMode,
            categories: parsedCategories
        });

        // Return in requested format
        if (format === 'text') {
            res.set('Content-Type', 'text/plain');
            res.send(generator.exportToText(calendar));
        } else {
            res.json({
                success: true,
                platform: selectedPlatform,
                dateRange: { startDate, endDate },
                mode: normalizedMode,
                categories: parsedCategories,
                totalPosts: calendar.length,
                calendar: calendar
            });
        }
    } catch (error) {
        console.error('Error generating calendar:', error);
        res.status(500).json({
            error: 'Failed to generate calendar',
            details: error.message
        });
    }
};

// Generate calendar endpoints
// Signed-in users only: every call spends AI quota.
app.post('/generate', requireAuth, generateCalendarHandler);

// Telegram bot endpoints
app.get('/telegram/status', requireAuth, async (req, res) => {
    try {
        if (isVercel) {
            // The configured address, so a forged Host header cannot move it.
            const siteUrl = process.env.PUBLIC_SITE_URL || getLinkedInOAuthConfig(req).siteUrl;
            await telegramService.setupWebhook(siteUrl);
        }
        const profile = await getProfile(req.userContext.userId);
        res.json({
            success: true,
            ...telegramService.getStatus(),
            linked: Boolean(profile?.telegramChatId)
        });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to load Telegram status', details: error.message });
    }
});

// Generates a one-time https://t.me/<bot>?start=<code> link tied to the
// signed-in user. Opening it in Telegram is what proves a given Telegram
// chat belongs to this person — see linkTelegramChatByCode in
// publishingStore.js and the /start handler in telegramService.js.
app.post('/telegram/link', requireAuth, async (req, res) => {
    try {
        if (!telegramService.isConfigured()) {
            return res.status(500).json({ success: false, error: 'Telegram bot is not configured on this server.' });
        }

        const { code } = await createTelegramLinkCode(req.userContext.userId);
        res.json({
            success: true,
            linkUrl: telegramService.getDeepLink(code),
            expiresInMinutes: 15
        });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to create Telegram link', details: error.message });
    }
});

app.post('/telegram/unlink', requireAuth, async (req, res) => {
    try {
        await unlinkTelegramChat(req.userContext.userId);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to unlink Telegram', details: error.message });
    }
});

// Sends the day's top stories to the signed-in person's OWN linked Telegram
// chat. The chat id comes from their profile, never from the request, so
// this cannot be used to make the bot message someone else.
app.post('/telegram/send-verification', requireAuth, async (req, res) => {
    try {
        const { companyName, website, services, industry } = req.body || {};
        const profile = await getProfile(req.userContext.userId);
        if (!profile?.telegramChatId) {
            return res.json({
                success: false,
                error: 'Link Telegram first: open the Publishing Hub and use "Link Telegram".'
            });
        }

        const result = await telegramService.sendTop3Verification(profile.telegramChatId, { companyName, website, services, industry });
        res.json(result);
    } catch (error) {
        console.error('Error sending Telegram verification:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to send Telegram verification',
            details: error.message
        });
    }
});

// Vercel Cron Endpoint: processes due queue items.
//
// Only the scheduler may call this. Set CRON_SECRET in the Vercel project
// settings: Vercel then sends it as "Authorization: Bearer <secret>" on every
// cron run and nothing else is accepted. Until it is set, only requests that
// identify as Vercel's cron runner are let through (weaker, since a header
// can be forged), so set the secret.
function isAuthorizedCronRequest(req) {
    const secret = process.env.CRON_SECRET;
    if (secret) {
        return req.headers.authorization === `Bearer ${secret}`;
    }
    if (!isVercel) {
        return false; // locally the built-in scheduler does this job
    }
    return String(req.headers['user-agent'] || '').startsWith('vercel-cron/');
}

app.get('/api/cron/publish', async (req, res) => {
    if (!isAuthorizedCronRequest(req)) {
        return res.status(401).json({ success: false, error: 'Not authorized.' });
    }

    try {
        // Normally a post is handled when its own time arrives; an external
        // scheduler (cron-job.org) calls this every few minutes for that.
        // CRON_LOOKAHEAD_HOURS is only for setups that rely on a once-a-day
        // cron: it sends the Telegram choices that many hours early.
        const lookaheadHours = Math.max(0, Number(process.env.CRON_LOOKAHEAD_HOURS || 0));
        const result = await publishDueQueueItems(
            { confirmationLookaheadMs: lookaheadHours * 60 * 60 * 1000 },
            { scope: 'all' }
        );
        res.json({ success: true, timestamp: new Date().toISOString(), ...result });
    } catch (error) {
        console.error('Cron publish error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Weekly research job (see "crons" in vercel.json). Skips itself when the
// playbook is still fresh, so calling it more often costs nothing.
app.get('/api/cron/research', async (req, res) => {
    if (!isAuthorizedCronRequest(req)) {
        return res.status(401).json({ success: false, error: 'Not authorized.' });
    }

    try {
        if (!(await playbookService.isRefreshDue())) {
            return res.json({ success: true, skipped: 'The playbook is still fresh.' });
        }
        const result = await runPlaybookRefresh();
        res.json({ success: result.ok, reason: result.reason || '', changes: result.changes || [] });
    } catch (error) {
        console.error('Research cron error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Telegram Webhook Endpoint: Triggered by Telegram when running serverless on Vercel
let webhookReRegistered = false;
app.post('/api/telegram/webhook', async (req, res) => {
    try {
        if (!telegramService.isValidWebhookSecret(req.get('x-telegram-bot-api-secret-token'))) {
            // A webhook registered before the secret existed sends no header.
            // Re-register once with the secret; Telegram retries the update.
            if (!webhookReRegistered && process.env.PUBLIC_SITE_URL) {
                webhookReRegistered = true;
                telegramService.setupWebhook(process.env.PUBLIC_SITE_URL).catch(() => {});
            }
            return res.status(401).json({ success: false, error: 'Unauthorized' });
        }
        await telegramService.handleWebhookUpdate(req.body);
        res.json({ success: true });
    } catch (error) {
        console.error('Telegram webhook error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

if (!isVercel) {
    app.listen(port, () => {
        console.log(`LinkedIn Post Generator API running on port ${port}`);
        console.log(`Visit http://localhost:${port} for API documentation`);
    });

    startScheduler();
    telegramService.startPolling();
}

module.exports = app;
