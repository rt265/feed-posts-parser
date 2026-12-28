import * as core from '@actions/core';
import axios from 'axios';
import * as cheerio from 'cheerio';
import { logger, handleError, withRetry, formatDate, IssueManager, ConcurrencyPool } from './utils.js';
import * as github from '@actions/github';

const RETRY_TIMES = core.getInput('retry_times') || 3;
const POSTS_COUNT = core.getInput('posts_count') || 2;
const DATE_FORMAT = core.getInput('date_format') || 'YYYY-MM-DD HH:mm:ss';
const CONCURRENCY_LIMIT = 10;
const TIMEZONE = core.getInput('timezone') || '+8';
const EXCLUDE_LABELS = (core.getInput('exclude_issue_with_labels') || '审核中, 审核失败, 失联')
  .split(',').map(s => s.trim()).filter(Boolean);
const INCLUDE_LABELS = (core.getInput('include_issue_with_labels') || '')
  .split(',').map(s => s.trim()).filter(Boolean);

async function parseFeed(feedUrl) {
  try {
    const response = await axios.get(feedUrl, {
      timeout: 15000,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36 (feed-post-parser/1.0; +https://github.com/xaoxuu/feed-posts-parser)",
        "Accept": "application/rss+xml, application/xml, text/xml;q=0.9",
        "Accept-Encoding": "gzip, deflate, br, zstd",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Cache-Control": "max-age=0"
      }
    });
    const $ = cheerio.load(response.data, { xmlMode: true });
    const posts = [];

    let isRss = false;
    let items = $('feed > entry');
    if (items.length === 0) {
      items = $('rss > channel > item');
      if (items.length > 0) {
        isRss = true;
      }
    }
    logger('info', `Feed URL: ${items.length} isRss: ${isRss}`);

    if (items.length === 0) {
      throw new Error('No feed entries found (unsupported feed format, empty feed, or non-XML response)');
    }

    items.slice(0, POSTS_COUNT).each((i, el) => {
      const $item = $(el);
      const title = $item.find('title').first().text();

      let link;
      if (isRss) {
        link = $item.find('link').first().text();
      } else { // Atom
        link = $item.find('link[rel="alternate"]').attr('href');
        if (!link) {
          link = $item.find('link').attr('href');
        }
      }

      let publishedDateStr;
      if (isRss) {
        publishedDateStr = $item.find('pubDate').first().text();
      } else { // Atom
        publishedDateStr = $item.find('published').first().text();
      }

      const formattedPublished = publishedDateStr ? formatDate(publishedDateStr, DATE_FORMAT, TIMEZONE) : '';
      logger('info', `Extracted - Title: ${title}, Link: ${link}, Published: ${formattedPublished}`);

      if (title && link) {
        posts.push({ title, link, published: formattedPublished });
      }
    });

    if (posts.length === 0) {
      throw new Error('No valid posts extracted from feed');
    }

    return posts;
  } catch (error) {
    // 抛出异常，让 withRetry 能够重试；彻底失败时由调用方保留旧 posts
    handleError(error, `Error parsing feed from ${feedUrl}`);
    throw error;
  }
}

async function processIssue(issue) {
  try {
    logger('info', `Processing issue #${issue.number}`);
    if (!issue.body) {
      logger('warn', `Issue #${issue.number} has no body content, skipping...`);
      return null;
    }

    const match = issue.body.match(/```json\s*\{[\s\S]*?\}\s*```/m);
    const jsonMatch = match ? match[0].match(/\{[\s\S]*\}/m) : null;

    if (!jsonMatch) {
      logger('warn', `No JSON content found in issue #${issue.number}`);
      return null;
    }

    logger('info', `Found JSON content in issue #${issue.number}, jsonMatch[0]: ${jsonMatch[0]}`);
    const jsonData = JSON.parse(jsonMatch[0]);
    logger('info', `Got JSON content in issue #${issue.number}`, jsonData);
    
    // 获取 feed 数据
    const feedUrl = jsonData.feed;
    if (feedUrl) {
      logger('info', `Getting feed data from ${feedUrl}`);
      try {
        jsonData.posts = await withRetry(() => parseFeed(feedUrl), RETRY_TIMES);
      } catch (error) {
        // 重试耗尽仍失败：跳过本次 issue 更新，保留 issue 中已有的 posts，避免清空历史数据
        logger('error', `Failed to update posts for issue #${issue.number} after ${RETRY_TIMES} attempts, keeping existing posts`);
        return null;
      }
    }

    logger('info', `Converted JSON content in issue #${issue.number}`, jsonData);
    const newBody = issue.body.replace(jsonMatch[0], JSON.stringify(jsonData, null, 2));
    return { data: jsonData, newBody: newBody };
  } catch (error) {
    handleError(error, `Error processing issue #${issue.number}`);
    return null;
  }
}

async function run() {
  const token =  process.env.GITHUB_TOKEN;
  const owner = github.context.repo.owner;
  const repo = github.context.repo.repo;
  const issueManager = new IssueManager(token);

  try {
    logger('info', `>> 开始`);
    const allIssues = await issueManager.getIssues(EXCLUDE_LABELS, INCLUDE_LABELS);

    const pool = new ConcurrencyPool(CONCURRENCY_LIMIT);

    for (const issue of allIssues) {
      await pool.add(async () => {
        const result = await processIssue(issue);
        if (result) {
          // 更新 issue body
          await issueManager.octokit.issues.update({
            owner,
            repo,
            issue_number: issue.number,
            body: result.newBody
          });
          logger('info', `Updated issue #${issue.number}`);
        }
      });
    }

    logger('info', `>> 结束`);
  } catch (error) {
    // handleError(error, 'Error processing issues');
    logger('error', `Error processing issues`);
    process.exit(1);
  }
}

run();
