// ---------------------------------------------------------------------------
// Draft flow: what happens between "a scheduled post is due" and "it is on
// LinkedIn".
//
//   prepareDrafts()  picks niche stories, writes three scored drafts and
//                    decides the link placement for this post
//   approveDraft()   publishes the draft the user approved - or, in dry-run
//                    mode, only records what would have been published
//
// Nothing in here sends Telegram messages (telegramService does that), and
// nothing publishes without an explicit approval for that exact draft.
// ---------------------------------------------------------------------------
const LinkedInPostGenerator = require('../linkedinPostGenerator');
const contentSettings = require('../config/contentSettings');
const newsService = require('./newsService');
const playbookService = require('./playbookService');
const storyScorer = require('./storyScorer');
const postWriter = require('./postWriter');
const platformPublishers = require('./platformPublishers');
const videoStudio = require('./videoStudio');

// What this user has already posted or been offered, newest first.
function historyFor(state, userId, excludeItemId = '') {
    const items = (state.queue || [])
        .filter((item) => item.userId === userId && item.id !== excludeItemId)
        .sort((a, b) => new Date(b.scheduledFor) - new Date(a.scheduledFor));
    const published = items.filter((item) => item.status === 'published');

    const usedLinks = new Set();
    items.forEach((item) => {
        if (item.metadata?.articleLink) usedLinks.add(item.metadata.articleLink);
        (item.metadata?.telegramOptions || []).forEach((option) => { if (option?.link) usedLinks.add(option.link); });
        (item.metadata?.drafts || []).forEach((draft) => { if (draft?.source_url) usedLinks.add(draft.source_url); });
    });

    return {
        published,
        usedLinks,
        recentStructures: published.map((item) => item.metadata?.structure).filter(Boolean),
        linkHistory: published.map((item) => item.metadata?.linkMode).filter(Boolean)
    };
}

function topicFor(category) {
    const settings = contentSettings.get();
    return category === newsService.NICHE_CATEGORY ? settings.niche : `${category} news`;
}

// Stories are tried three at a time: when none of a batch's drafts is good
// enough, the next three are written, as long as there is time left.
const BATCH_SIZE = 3;
const MAX_BATCHES = 3;

// Vercel stops a function after 60 seconds, so another batch is only started
// if it can be expected to finish. A long-running server has no such limit.
function searchBudgetMs() {
    return process.env.VERCEL ? 50000 : 5 * 60 * 1000;
}

// Returns { drafts, linkMode, topic, playbookVersion, flags, reason, triedLinks }.
// `drafts` is empty (with a reason, for the logs) when nothing good enough was
// found this time; the scheduler then looks again later.
//   options.myAngle   - the user's own line, woven into every draft verbatim
//   options.stories   - reuse these stories instead of picking new ones
//   options.generator - injected in tests
async function prepareDrafts({ queueItem, state, options = {} }) {
    const generator = options.generator || new LinkedInPostGenerator();
    const category = newsService.normalizeCategory(queueItem.metadata?.category) || newsService.NICHE_CATEGORY;
    const topic = topicFor(category);
    const playbook = await playbookService.getPlaybook();
    const history = historyFor(state, queueItem.userId, queueItem.id);
    const learning = playbookService.applyAccountLearning(playbook, history.published);

    const started = Date.now();
    const triedLinks = [];
    const nothing = (reason) => ({ drafts: [], reason, triedLinks, topic, playbookVersion: playbook.version, flags: learning.flags });

    let pool = options.stories || [];
    if (!pool.length) {
        // Stories already written from for this slot did not pass: skip them.
        const earlier = queueItem.metadata?.draftSearch?.triedLinks || [];
        const picked = await storyScorer.pickStories(category, {
            generator,
            playbook,
            excludeUrls: new Set([...history.usedLinks, ...earlier]),
            limit: BATCH_SIZE * MAX_BATCHES
        });
        pool = picked.stories;
        if (!pool.length) {
            return nothing(picked.reason || 'No suitable story right now.');
        }
    }

    let stories = [];
    let passing = [];
    let written = 0;
    let lastBatchMs = 0;
    for (let start = 0; start < pool.length && !passing.length; start += BATCH_SIZE) {
        if (start && Date.now() - started + lastBatchMs > searchBudgetMs()) break;
        const batchStarted = Date.now();
        stories = pool.slice(start, start + BATCH_SIZE);
        const drafts = await postWriter.writeOptions({
            generator,
            stories,
            topic,
            playbook,
            recentStructures: history.recentStructures,
            preferredStructure: learning.overrides.preferredStructure,
            myAngle: options.myAngle || ''
        });
        // No drafts at all means the models did not answer, which says
        // nothing about these stories: leave them to be tried again.
        if (!drafts.length) break;
        written += drafts.length;
        triedLinks.push(...stories.map((story) => story.link).filter(Boolean));
        passing = selectPassingDrafts(drafts);
        lastBatchMs = Date.now() - batchStarted;
    }

    if (!passing.length) {
        return nothing(written
            ? `None of ${written} drafts reached the quality bar (${contentSettings.get().qualityMinScore}/10, no invented facts).`
            : 'The AI models did not respond.');
    }

    // One link placement per post, so results can be compared between posts.
    const linkMode = options.linkMode || postWriter.chooseLinkMode(history.linkHistory, playbook, learning.overrides.linkMode);

    return {
        drafts: passing.map((draft) => ({ ...draft, final_text: postWriter.assemblePost(draft, linkMode) })),
        linkMode,
        topic,
        // Kept so a "my angle" redraft reuses the same stories.
        stories: stories.map(({ title, summary, detail, link, source, publishedAt, angle, scores }) => ({ title, summary, detail, link, source, publishedAt, angle, scores })),
        playbookVersion: playbook.version,
        flags: learning.flags,
        triedLinks,
        reason: ''
    };
}

// Only drafts that cleared the quality bar may be offered. A draft that
// failed (low score, invented facts, banned phrases, format problems) is
// dropped here, so it can never be approved from Telegram.
function selectPassingDrafts(drafts) {
    return (drafts || []).filter((draft) => draft?.meta?.score?.passed === true);
}

// Everything recorded about a post once it has been approved. These fields
// are what the performance view groups by (see supabase-migration-content.sql).
function publishedMetadata(queueItem, draft, linkMode, choiceIndex) {
    const { final_text: finalText, meta, ...structured } = draft;
    const previous = { ...(queueItem.metadata || {}) };
    delete previous.drafts;
    delete previous.stories;

    return {
        ...previous,
        chosenOption: choiceIndex + 1,
        contentStatus: 'generated',
        confirmedAt: new Date().toISOString(),
        articleTitle: (queueItem.metadata?.stories || []).find((story) => story.link === draft.source_url)?.title || previous.articleTitle || '',
        articleLink: draft.source_url,
        structure: meta.structure,
        hookType: meta.hookType,
        topic: meta.topic,
        linkMode,
        hashtagCount: draft.hashtags.length,
        qualityScore: meta.score.overall,
        qualityDetail: { hook: meta.score.hook, specificity: meta.score.specificity, opinion: meta.score.opinion, originality: meta.score.originality },
        // Filled in by hand from LinkedIn analytics (Publishing Hub).
        metrics: previous.metrics || { impressions: null, reactions: null, comments: null, saves: null, reposts: null },
        // The contract for Video Studio.
        structured
    };
}

// How long an approved post waits for its video before going out as text.
const VIDEO_WAIT_MS = 60 * 60 * 1000;

// Publishes one approved draft. Returns { patch, published, dryRun, note }.
// `patch` is what the caller saves on the queue item.
async function approveDraft({ queueItem, account, choiceIndex }) {
    const settings = contentSettings.get();
    const draft = (queueItem.metadata?.drafts || [])[choiceIndex];
    if (!draft) {
        throw new Error('That draft no longer exists.');
    }

    const linkMode = queueItem.metadata?.linkMode || 'none';
    const metadata = publishedMetadata(queueItem, draft, linkMode, choiceIndex);
    const patch = { content: draft.final_text, metadata, updatedAt: new Date().toISOString() };

    // Video Studio handoff: records what was sent (or would be) on the post.
    // A failure here never blocks the LinkedIn post.
    const video = await videoStudio.handOff({ structured: metadata.structured, meta: { ...draft.meta, structure: metadata.structure, topic: metadata.topic } });
    if (video.status !== 'skipped') {
        metadata.videoStudio = { status: video.status, payload: video.payload, runId: video.runId || null, error: video.error || null };
    }

    if (settings.dryRun) {
        patch.status = 'failed';
        patch.error = 'Dry run: this post was approved but NOT published.';
        patch.metadata = { ...metadata, dryRun: true };
        return { patch, published: false, dryRun: true, note: 'Dry run: nothing was sent to LinkedIn.' };
    }

    // A video is being made: hold the post so both go out together. The
    // scheduler picks it up, waits for the video and publishes (text only if
    // the video fails or takes longer than the wait).
    if (video.status === 'sent' && video.runId) {
        const now = Date.now();
        metadata.videoStudio.waitUntil = new Date(now + VIDEO_WAIT_MS).toISOString();
        patch.status = 'scheduled';
        patch.scheduledFor = new Date(now).toISOString();
        patch.error = null;
        patch.errorStatus = null;
        return { patch, published: false, dryRun: false, waitingForVideo: true, note: '' };
    }

    const result = await platformPublishers.publishToPlatform('linkedin', account, { content: draft.final_text });
    patch.status = 'published';
    patch.publishedAt = new Date().toISOString();
    patch.providerId = result.providerId || null;
    patch.providerResponse = result.providerResponse || null;
    patch.error = null;
    patch.errorStatus = null;

    let note = '';
    if (linkMode === 'first_comment' && draft.source_url) {
        try {
            await platformPublishers.commentOnLinkedInPost(account, result.providerId, draft.source_url);
            patch.metadata.linkComment = 'posted';
        } catch (error) {
            // The post itself is live; only the comment failed.
            patch.metadata.linkComment = 'failed';
            patch.metadata.linkCommentError = String(error.response?.data?.message || error.message).slice(0, 200);
            note = `The link could not be added as the first comment automatically. Add it yourself: ${draft.source_url}`;
        }
    }

    return { patch, published: true, dryRun: false, note };
}

module.exports = { prepareDrafts, approveDraft, historyFor, topicFor, publishedMetadata, selectPassingDrafts };
