// ---------------------------------------------------------------------------
// Builds the evaluation set: real recent stories from the niche feeds,
// saved for labelling. Each story gets label: null until a person marks it.
//
//   node scripts/build-eval-set.js            -> content/eval/stories.json
//
// Labels used later:
//   relevant  : true / false   (is this story for the niche?)
//   good_post : true / false   (would you approve a post written from it?)
// ---------------------------------------------------------------------------
process.env.VERCEL = process.env.VERCEL || '1';
require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const newsService = require('../services/newsService');
const storyScorer = require('../services/storyScorer');

const OUT_DIR = path.join(__dirname, '..', 'content', 'eval');
const OUT_FILE = path.join(OUT_DIR, 'stories.json');
const TARGET = Number(process.argv[2]) || 40;

(async () => {
    // Use the whole recent pool, not just 48 hours, so there is enough to label.
    const pool = await newsService.getArticlesForCategory(newsService.NICHE_CATEGORY);
    const recent = newsService.selectFreshArticles(pool, { limit: 200 });
    const unique = storyScorer.dedupeStories(recent).slice(0, TARGET);

    const stories = unique.map((story, index) => ({
        id: `s${String(index + 1).padStart(2, '0')}`,
        title: story.title,
        source: story.source,
        link: story.link,
        publishedAt: story.publishedAt,
        summary: String(story.summary || '').slice(0, 400),
        relevant: null,
        good_post: null,
        note: ''
    }));

    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ createdAt: new Date().toISOString(), niche: require('../config/contentSettings').get().niche, stories }, null, 2), 'utf8');
    console.log(`Wrote ${stories.length} stories to ${OUT_FILE}`);
    process.exit(0);
})().catch((error) => {
    console.error('Failed:', error.message);
    process.exit(1);
});
