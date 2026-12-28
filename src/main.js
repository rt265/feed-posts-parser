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
const MAX_FEED_BYTES = 5 * 1024 * 1024;
const USER_STRING_FIELDS = ['title', 'url', 'icon', 'screenshot', 'description', 'feed'];

// 只保留模板约定的字段，忽略用户自行填写的 posts 等额外字段
function sanitizeUserData(raw) {
  const data = {};
  for (const field of USER_STRING_FIELDS) {
    data[field] = typeof raw[field] === 'string' ? raw[field] : '';
  }
  data.posts = [];
  return data;
}

function isPrivateHost(host) {
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host.includes(':')) {
    return host === '::1' || host === '0:0:0:0:0:0:0:1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80');
  }
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) {
      return true;
    }
  }
  return false;
}

function validateFeedUrl(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error(`Invalid feed URL: ${urlString}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`Unsupported feed URL protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isPrivateHost(host)) {
    throw new Error(`Feed URL points to a private or local address: ${host}`);
  }
  return parsed.toString();
}

async function parseFeed(feedUrl) {
  try {
    const safeUrl = validateFeedUrl(feedUrl);
    const response = await axios.get(safeUrl, {
      timeout: 15000,
      maxContentLength: MAX_FEED_BYTES,
      maxBodyLength: MAX_FEED_BYTES,
      maxRedirects: 3,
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
    if (items.length === 0) {
      // RSS 1.0 (RDF)
      const rdfItems = $('rdf\\:RDF > item, RDF > item');
      if (rdfItems.length > 0) {
        items = rdfItems;
        isRss = true;
      }
    }
    logger('info', `Feed URL: ${items.length} isRss: ${isRss}`);

    if (items.length === 0) {
      throw new Error('No feed entries found (unsupported feed format, empty feed, or non-XML response)');
    }

    items.slice(0, POSTS_COUNT).each((i, el) => {
      const $item = $(el);
      const title = $item.find('title').first().text().trim();

      const getFirstText = (selectors) => {
        for (const selector of selectors) {
          const value = $item.find(selector).first().text().trim();
          if (value) return value;
        }
        return '';
      };

      let link;
      if (isRss) {
        link = $item.find('link').first().text();
      } else { // Atom
        link = $item.find('link[rel="alternate"]').attr('href');
        if (!link) {
          link = $item.find('link:not([rel])').attr('href');
        }
        if (!link) {
          // 避免兜底选到 rel="self" / enclosure 等非文章链接
          link = $item.find('link[href]').filter((idx, el) => {
            const rel = ($(el).attr('rel') || '').toLowerCase();
            return !['self', 'enclosure', 'replies', 'via', 'hub'].includes(rel);
          }).first().attr('href');
        }
      }
      link = typeof link === 'string' ? link.trim() : '';

      let publishedDateStr;
      if (isRss) {
        publishedDateStr = getFirstText(['pubDate', 'dc\\:date', 'published', 'updated']);
      } else { // Atom
        publishedDateStr = getFirstText(['published', 'updated', 'dc\\:date', 'pubDate']);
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
    const jsonData = sanitizeUserData(JSON.parse(jsonMatch[0]));
    logger('info', `Got JSON content in issue #${issue.number}`, jsonData);

    // 获取 feed 数据
    jsonData.feed = jsonData.feed.trim();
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
    } else {
      // 没有 feed 的友链不保留 posts，避免用户自行伪造
      jsonData.posts = [];
    }

    logger('info', `Converted JSON content in issue #${issue.number}`, jsonData);
    // 使用函数替换，避免文章标题中的 $& / $$ 等被 String.replace 当作特殊模式
    const newBody = issue.body.replace(jsonMatch[0], () => JSON.stringify(jsonData, null, 2));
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
    let failedUpdates = 0;

    for (const issue of allIssues) {
      await pool.add(async () => {
        try {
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
        } catch (error) {
          // 单条 issue 失败不影响其余 issue
          failedUpdates++;
          logger('error', `Failed to update issue #${issue.number}: ${error.message}`);
        }
      });
    }

    if (failedUpdates > 0) {
      core.warning(`Failed to update ${failedUpdates} issue(s); remaining issues were processed`);
    }
    logger('info', `>> 结束`);
  } catch (error) {
    // handleError(error, 'Error processing issues');
    logger('error', `Error processing issues`);
    process.exit(1);
  }
}

run();
