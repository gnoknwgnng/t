// Hands an approved draft to Video Studio (the GitHub-based video pipeline in
// C:\Users\somav\OneDrive\Desktop\video-studio). Video Studio's intake is a
// GitHub Actions dispatch that takes a topic, notes and options and returns a
// run id. This module builds that request from the draft's `structured` fields.
//
// Safety: the handoff only happens when POSTCRAFT_VIDEO_STUDIO is on. Even then
// it is a dry run unless POSTCRAFT_VIDEO_STUDIO_LIVE is also on, and a live
// call needs VIDEO_STUDIO_URL and VIDEO_STUDIO_TOKEN. Nothing is rendered or
// published by PostCraft itself; a human still checks the video before sharing.

const contentSettings = require('../config/contentSettings');

// Post structure -> Video Studio format option (see the README's CHOICES list).
const FORMAT_FOR_STRUCTURE = {
    contrarian: 'explainer',
    story_lesson: 'story',
    three_point: 'listicle',
    question_led: 'explainer',
    before_after: 'comparison'
};

function clean(value, max) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Builds the Video Studio request from an approved draft's structured fields.
function buildRequest(structured, meta = {}) {
    const beats = Array.isArray(structured?.script_beats) ? structured.script_beats : [];
    const onScreen = Array.isArray(structured?.on_screen_text) ? structured.on_screen_text : [];
    const topic = clean(structured?.hook || meta.topic, 300);
    const notes = [
        ...beats.map((beat) => clean(beat, 300)),
        onScreen.length ? `On screen: ${onScreen.map((text) => clean(text, 80)).join(' | ')}` : '',
        structured?.source_url ? `Source: ${clean(structured.source_url, 300)}` : ''
    ].filter(Boolean).join('\n').slice(0, 4000);

    const options = [
        `format=${FORMAT_FOR_STRUCTURE[meta.structure] || 'explainer'}`,
        'duration=short',
        'tone=professional',
        'music=tech',
        'subtitles=kinetic',
        'pace=normal'
    ];

    return { topic, notes, language: 'en', options: options.join('; ') };
}

// Sends the request, or records what would be sent when in dry-run mode.
// Returns { status: 'skipped' | 'dry_run' | 'sent' | 'failed', ... }.
async function handOff({ structured, meta }) {
    const settings = contentSettings.get();
    if (!settings.videoStudio.enabled) return { status: 'skipped' };

    const payload = buildRequest(structured, meta);
    if (!settings.videoStudio.live) return { status: 'dry_run', payload };

    const url = process.env.VIDEO_STUDIO_URL;
    const token = process.env.VIDEO_STUDIO_TOKEN;
    if (!url || !token) {
        return { status: 'failed', payload, error: 'VIDEO_STUDIO_URL and VIDEO_STUDIO_TOKEN must be set for a live handoff.' };
    }

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify(payload)
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
            return { status: 'failed', payload, error: `Video Studio answered ${response.status}: ${clean(body.error, 200)}` };
        }
        return { status: 'sent', payload, runId: body.run_id || null };
    } catch (error) {
        return { status: 'failed', payload, error: clean(error.message, 200) };
    }
}

// Asks Video Studio how a run is doing. Returns
// { state: 'rendering' | 'ready' | 'failed' | 'unknown', video, error }.
// `video` is { url, size, tag } once the finished MP4 is released. 'unknown'
// means Video Studio could not be reached; the caller simply asks again later.
async function checkRun(runId) {
    const base = process.env.VIDEO_STUDIO_URL;
    const token = process.env.VIDEO_STUDIO_TOKEN;
    if (!base || !token || !runId) {
        return { state: 'unknown', video: null, error: 'Video Studio is not configured.' };
    }

    // VIDEO_STUDIO_URL points at .../api/make; the status endpoint sits beside it.
    const url = `${base.replace(/\/api\/make\/?(\?.*)?$/, '').replace(/\/+$/, '')}/api/run-video?run_id=${encodeURIComponent(runId)}`;
    try {
        const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
            return { state: 'unknown', video: null, error: `Video Studio answered ${response.status}: ${clean(body.error, 200)}` };
        }
        if (body.video && body.video.url) {
            return { state: 'ready', video: { url: body.video.url, size: body.video.size || null, tag: body.video.tag || null }, error: null };
        }
        if (body.status === 'completed' && body.conclusion && body.conclusion !== 'success') {
            return { state: 'failed', video: null, error: `the video run ended as "${clean(body.conclusion, 40)}"` };
        }
        return { state: 'rendering', video: null, error: null };
    } catch (error) {
        return { state: 'unknown', video: null, error: clean(error.message, 200) };
    }
}

module.exports = { buildRequest, handOff, checkRun, FORMAT_FOR_STRUCTURE };
