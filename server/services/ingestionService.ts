import { v4 as uuid } from 'uuid';
import fetch from 'node-fetch';
import metascraper from 'metascraper';
import metascraperTitle from 'metascraper-title';
import metascraperDescription from 'metascraper-description';
import metascraperAuthor from 'metascraper-author';
import metascraperDate from 'metascraper-date';
import metascraperUrl from 'metascraper-url';
import metascraperPublisher from 'metascraper-publisher';
import metascraperImage from 'metascraper-image';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import keywordExtractor from 'keyword-extractor';
import OpenAI from 'openai';
import { db } from '../db';
import { knowledgeItems } from '../../shared/schema';
import { eq } from 'drizzle-orm';

// Initialize metascraper with all extractors
const scraper = metascraper([
  metascraperTitle(),
  metascraperDescription(),
  metascraperAuthor(),
  metascraperDate(),
  metascraperUrl(),
  metascraperPublisher(),
  metascraperImage()
]);

// Job tracking for SSE streaming
export interface IngestionJob {
  id: string;
  status: 'queued' | 'fetching' | 'parsing' | 'enriching' | 'classifying' | 'done' | 'error';
  events: Array<{ t: number; type: string; data: any }>;
  result?: any;
  error?: string;
  _sentCount?: number;
}

const jobs = new Map<string, IngestionJob>();

// OpenAI client initialization
const openai = process.env.OPENAI_API_KEY 
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;

// Utility functions
const domainFromUrl = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};

const nowISO = () => new Date().toISOString();

function pushEvent(job: IngestionJob, type: string, data: any) {
  job.events.push({ t: Date.now(), type, data });
}

// Main ingestion function
export async function createIngestionJob(url: string): Promise<string> {
  const id = uuid();
  const job: IngestionJob = { id, status: 'queued', events: [] };
  jobs.set(id, job);

  // Process asynchronously
  processIngestion(job, url).catch(err => {
    job.status = 'error';
    job.error = String(err?.message || err);
    pushEvent(job, 'error', { message: job.error });
  });

  return id;
}

export function getJob(id: string): IngestionJob | undefined {
  return jobs.get(id);
}

async function processIngestion(job: IngestionJob, url: string) {
  // Phase 1: Fetching
  job.status = 'fetching';
  pushEvent(job, 'phase', { phase: 'Fetching content from URL' });

  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': 'TagTeamKnowledgeHub/2.0' }
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch URL: ${response.status} ${response.statusText}`);
  }

  const html = await response.text();
  const finalUrl = response.url || url;
  pushEvent(job, 'progress', { msg: 'Content fetched', size: html.length });

  // Phase 2: Parsing
  job.status = 'parsing';
  pushEvent(job, 'phase', { phase: 'Extracting metadata and content' });

  // Extract metadata using metascraper
  const metadata = await scraper({ html, url: finalUrl });
  
  // Parse with JSDOM and Readability for main content
  const dom = new JSDOM(html, { url: finalUrl });
  const doc = dom.window.document;
  
  let mainContent = '';
  try {
    const reader = new Readability(doc);
    const article = reader.parse();
    mainContent = article?.textContent || '';
  } catch (e) {
    // Fallback to basic text extraction
    mainContent = doc.body?.textContent?.replace(/\s+/g, ' ')?.trim()?.slice(0, 20000) || '';
  }

  // Extract keywords
  const keywords = keywordExtractor.extract(
    mainContent || metadata.description || '',
    { 
      language: 'english',
      remove_digits: true,
      return_changed_case: true,
      remove_duplicates: true
    }
  ).slice(0, 15);

  pushEvent(job, 'progress', { msg: 'Content parsed', keywords: keywords.length });

  // Phase 3: AI Enrichment
  job.status = 'enriching';
  pushEvent(job, 'phase', { phase: 'Enriching with AI analysis' });

  let aiEnrichment = {
    summary: '',
    tags: [] as string[],
    categoryPath: [] as string[],
    confidence: {} as Record<string, number>,
    sourceLanguage: 'en',
    contentType: 'article',
    sentiment: 'neutral',
    priority: 3,
    estimatedReadTime: Math.ceil(mainContent.split(' ').length / 250)
  };

  if (openai) {
    try {
      const prompt = `Analyze this content and provide rich metadata for a knowledge management system.

URL: ${finalUrl}
Title: ${metadata.title || doc.title}
Publisher: ${metadata.publisher || ''}
Content preview: ${mainContent.slice(0, 3000)}

Return a JSON object with these fields:
- summary: 2-3 sentence executive summary
- tags: array of 8-12 relevant lowercase tags (single words preferred)
- categoryPath: hierarchical categorization array (e.g., ["Technology", "AI Tools", "Language Models"])
- sentiment: positive/negative/neutral
- priority: 1-5 (5=critical)
- contentType: article/documentation/news/tutorial/reference/video/tool
- sourceLanguage: ISO 639-1 code
- keyTopics: array of 3-5 main topics discussed
- targetAudience: brief description of intended readers
- actionableInsights: array of 2-3 key takeaways

Only return valid JSON.`;

      const completion = await openai.chat.completions.create({
        model: 'gpt-4o', // the newest OpenAI model is "gpt-4o" which was released May 13, 2024. do not change this unless explicitly requested by the user
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
        response_format: { type: 'json_object' }
      });

      const aiResult = JSON.parse(completion.choices[0].message.content || '{}');
      aiEnrichment = { ...aiEnrichment, ...aiResult };
      
      pushEvent(job, 'progress', { msg: 'AI enrichment complete', tags: aiEnrichment.tags.length });
    } catch (e) {
      console.error('AI enrichment failed:', e);
      pushEvent(job, 'warn', { msg: 'AI enrichment failed, using fallback', error: String(e) });
    }
  }

  // Phase 4: Classification and Storage
  job.status = 'classifying';
  pushEvent(job, 'phase', { phase: 'Classifying and storing in database' });

  const domain = domainFromUrl(finalUrl);
  
  // Build confidence scores
  const confidenceScores = {
    name: metadata.title ? 0.95 : 0.7,
    description: metadata.description ? 0.9 : (aiEnrichment.summary ? 0.8 : 0.5),
    tags: aiEnrichment.tags.length > 5 ? 0.85 : 0.6,
    category: aiEnrichment.categoryPath.length > 0 ? 0.9 : 0.6,
    company: domain ? 0.8 : 0.4,
    sourceMetadata: metadata.author ? 0.9 : 0.5
  };

  // Prepare the knowledge item for database
  const newItem = {
    url: finalUrl,
    name: metadata.title || doc.title || 'Untitled',
    description: aiEnrichment.summary || metadata.description || '',
    category: aiEnrichment.categoryPath[0] || inferCategory(domain, metadata, keywords),
    hierarchicalCategory: {
      primary: aiEnrichment.categoryPath[0] || 'General',
      secondary: aiEnrichment.categoryPath[1] || null,
      tertiary: aiEnrichment.categoryPath[2] || null
    },
    tags: Array.from(new Set([...aiEnrichment.tags, ...keywords.slice(0, 5)])),
    company: makeCompanyGuess(domain, metadata.publisher),
    author: metadata.author || null,
    publicationDate: metadata.date ? new Date(metadata.date) : null,
    contentType: aiEnrichment.contentType || 'article',
    sentiment: aiEnrichment.sentiment || 'neutral',
    priority: aiEnrichment.priority || 3,
    estimatedReadTime: aiEnrichment.estimatedReadTime,
    sourceLanguage: aiEnrichment.sourceLanguage || 'en',
    status: 'active',
    favorite: false,
    rating: 0,
    accessCount: 0,
    lastAccessedAt: null,
    notes: '',
    
    // Auto-enrichment metadata
    autoEnriched: true,
    enrichmentConfidence: confidenceScores,
    enrichmentMetadata: {
      ingestionJobId: job.id,
      fetchedAt: nowISO(),
      metascraperData: metadata,
      aiEnrichment: aiEnrichment,
      extractedKeywords: keywords,
      contentLength: mainContent.length
    },
    
    // Rich metadata fields
    sourceMetadata: {
      publisher: metadata.publisher || null,
      imageUrl: metadata.image || null,
      faviconUrl: `https://www.google.com/s2/favicons?domain=${domain}&sz=64`,
      domain: domain
    },
    
    createdAt: new Date(),
    updatedAt: new Date()
  };

  // Insert into database
  const insertResult = await db.insert(knowledgeItems).values(newItem as any).returning();
  const insertedItem = insertResult[0];

  job.status = 'done';
  job.result = insertedItem;
  pushEvent(job, 'complete', { item: insertedItem });

  // Trigger hierarchy rebalancing if needed
  const itemCountResult = await db.select({ count: knowledgeItems.id }).from(knowledgeItems);
  const totalItems = (itemCountResult as any)[0]?.count || 0;
  if (totalItems % 10 === 0) {
    pushEvent(job, 'info', { msg: 'Triggering hierarchy rebalancing' });
    // Call your existing rebalancing service here if needed
  }
}

// Helper functions
function inferCategory(domain: string, metadata: any, keywords: string[]): string {
  const text = `${domain} ${metadata.publisher || ''} ${metadata.title || ''} ${keywords.join(' ')}`.toLowerCase();
  
  if (/\b(ai|machine learning|ml|neural|gpt|llm)\b/.test(text)) return 'AI Tools';
  if (/\b(hr|human resources|hiring|onboarding|benefits|payroll)\b/.test(text)) return 'Human Resources';
  if (/\b(marketing|advertising|brand|social media|campaign)\b/.test(text)) return 'Marketing';
  if (/\b(sales|crm|pipeline|leads|revenue)\b/.test(text)) return 'Sales';
  if (/\b(finance|accounting|budget|invoice|payment)\b/.test(text)) return 'Finance';
  if (/\b(project|task|sprint|agile|scrum)\b/.test(text)) return 'Project Management';
  if (/\b(code|api|github|programming|software|dev)\b/.test(text)) return 'Development';
  if (/\b(design|ux|ui|figma|sketch|prototype)\b/.test(text)) return 'Design';
  if (/\b(data|analytics|metrics|dashboard|kpi)\b/.test(text)) return 'Analytics';
  if (/\b(legal|compliance|contract|policy|regulation)\b/.test(text)) return 'Legal';
  
  return 'General';
}

function makeCompanyGuess(domain: string, publisher?: string): string {
  if (publisher) return publisher;
  if (!domain) return '';
  
  const core = domain.split('.').slice(-2, -1)[0] || domain.split('.')[0];
  return core
    .replace(/-/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
}

// SSE streaming helper
export function* streamJobEvents(jobId: string) {
  const job = jobs.get(jobId);
  if (!job) return;

  let lastSent = 0;
  
  // Send existing events
  for (const event of job.events) {
    yield event;
    lastSent++;
  }

  // Poll for new events
  while (job.status !== 'done' && job.status !== 'error') {
    // Wait a bit
    const waitPromise = new Promise(resolve => setTimeout(resolve, 250));
    
    // Check for new events
    if (job.events.length > lastSent) {
      for (let i = lastSent; i < job.events.length; i++) {
        yield job.events[i];
      }
      lastSent = job.events.length;
    }
  }

  // Send final status
  yield { t: Date.now(), type: 'status', data: { status: job.status } };
}