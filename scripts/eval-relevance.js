// ---------------------------------------------------------------------------
// Measures the relevance filter against the labelled evaluation set.
//
//   node scripts/eval-relevance.js
//
// For each labelled story the live scoring prompt is run once. A story is
// "predicted relevant" at a threshold when BOTH its relevance and its
// so-what score reach that threshold, exactly as the live filter decides.
// Prints precision / recall at thresholds 6, 7 and 8, and lists the misses.
// ---------------------------------------------------------------------------
process.env.VERCEL = process.env.VERCEL || '1';
require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const LinkedInPostGenerator = require('../linkedinPostGenerator');
const storyScorer = require('../services/storyScorer');
const contentSettings = require('../config/contentSettings');

const FILE = path.join(__dirname, '..', 'content', 'eval', 'stories.json');
const THRESHOLDS = [6, 7, 8];

(async () => {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const labelled = data.stories.filter((story) => typeof story.relevant === 'boolean');
    const generator = new LinkedInPostGenerator();
    const topic = contentSettings.get().niche;

    // Score in batches of 10, the same size the live scorer uses.
    const scored = new Map();
    for (let index = 0; index < labelled.length; index += 10) {
        const batch = labelled.slice(index, index + 10);
        const candidates = batch.map((story) => ({ title: story.title, summary: story.summary, publishedAt: story.publishedAt, link: story.link }));
        const prompt = storyScorer.buildScoringPrompt(topic, candidates, { niche_trends: [] });
        const result = await generator.generateJSON(prompt, { temperature: 0.2, fast: true });
        const ranked = storyScorer.rankStories(candidates, Array.isArray(result?.scores) ? result.scores : [], { minScore: 0, freshHours: 168 });
        batch.forEach((story, i) => {
            const match = ranked.find((item) => item.title === story.title);
            scored.set(story.id, match ? match.scores : { relevance: 0, soWhat: 0 });
        });
        console.log(`scored ${Math.min(index + 10, labelled.length)} / ${labelled.length}`);
    }

    console.log(`\nLabelled stories: ${labelled.length} (relevant: ${labelled.filter((s) => s.relevant).length})\n`);
    console.log('threshold  precision  recall  passed  true-pos  false-pos  missed');
    for (const threshold of THRESHOLDS) {
        let tp = 0, fp = 0, fn = 0;
        labelled.forEach((story) => {
            const s = scored.get(story.id);
            const predicted = s.relevance >= threshold && s.soWhat >= threshold;
            if (predicted && story.relevant) tp += 1;
            if (predicted && !story.relevant) fp += 1;
            if (!predicted && story.relevant) fn += 1;
        });
        const passed = tp + fp;
        const precision = passed ? (tp / passed) : 0;
        const recall = (tp + fn) ? (tp / (tp + fn)) : 0;
        console.log(`${String(threshold).padEnd(9)}  ${(precision * 100).toFixed(0).padStart(7)}%  ${(recall * 100).toFixed(0).padStart(5)}%  ${String(passed).padStart(6)}  ${String(tp).padStart(8)}  ${String(fp).padStart(9)}  ${String(fn).padStart(6)}`);
    }

    console.log('\nAt threshold 7, the misses:');
    labelled.forEach((story) => {
        const s = scored.get(story.id);
        const predicted = s.relevance >= 7 && s.soWhat >= 7;
        if (predicted !== story.relevant) {
            console.log(`  ${story.id} ${predicted ? 'passed but NOT relevant' : 'blocked but relevant'} (rel ${s.relevance}, so-what ${s.soWhat}): ${story.title.slice(0, 90)}`);
        }
    });

    fs.writeFileSync(path.join(path.dirname(FILE), 'last-run.json'), JSON.stringify({ ranAt: new Date().toISOString(), scores: Object.fromEntries(scored) }, null, 2));
    process.exit(0);
})().catch((error) => {
    console.error('Evaluation failed:', error.message);
    process.exit(1);
});
