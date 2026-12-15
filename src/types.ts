// Shared types for the Net project

export interface NetSource {
  id: string;
  source_type: 'rss' | 'reddit' | 'hackernews';
  label: string;
  config: Record<string, unknown>;
  enabled: boolean;
  last_fetched_at: string | null;
  error_count: number;
  created_at: string;
}

export interface NetArticle {
  id: string;
  source_id: string;
  title: string;
  url: string;
  snippet: string | null;
  author: string | null;
  image_url: string | null;
  published_at: string | null;
  fetched_at: string;
  content_hash: string;
  fingerprint: string;
  interest_score: number;
  matched_interests: string[] | null;
}

export type ReadState = 'unread' | 'read';

export interface NetReadState {
  article_id: string;
  state: ReadState;
  /** Independent of `state`: a saved article can be read or unread. */
  saved: number;
  read_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface NetInterest {
  id: string;
  keyword: string;
  weight: number;
  category: string | null;
}

// API response types
export interface ArticleListItem extends NetArticle {
  state: ReadState;
  saved: boolean;
  read_at: string | null;
  source_label: string;
}

export interface FetchResult {
  source_id: string;
  articles_found: number;
  articles_new: number;
  articles_duplicate: number;
  error?: string;
}

export interface SourceOption {
  id: string;
  label: string;
  source_type: string;
  count: number;
}

export interface DashboardData {
  total_unread: number;
  total_saved: number;
  articles: ArticleListItem[];
  sources: SourceOption[];
  /**
   * The watermark this view is pinned to: the feed as it stood when it was
   * opened. The client sends it back as `before` on every top-up, so what the
   * view shows stops changing except by reading, and new arrivals wait for a
   * refresh.
   */
  snapshot: string | null;
  /** Articles that have arrived since the pin and are hidden by it. */
  newer: number;
}

export interface FetchJob {
  id: string;
  started_at: string;
  completed_at: string | null;
  total_sources: number;
  completed_sources: number;
  results: FetchResult[];
}
