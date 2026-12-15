-- Net: Database schema for the doom-scroll antidote

-- Users (multi-user ready)
CREATE TABLE IF NOT EXISTS net_users (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    username TEXT NOT NULL UNIQUE,
    display_name TEXT,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Default user
INSERT OR IGNORE INTO net_users (id, username, display_name) VALUES
    ('default', 'scott', 'Scott');

-- Content sources (RSS feeds, Reddit subs, HN)
CREATE TABLE IF NOT EXISTS net_sources (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    source_type TEXT NOT NULL CHECK (source_type IN ('rss', 'reddit', 'hackernews')),
    label TEXT NOT NULL,
    config JSONB NOT NULL,  -- {url: string, ...} for RSS, {subreddit: string, ...} for Reddit
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    last_fetched_at TIMESTAMP,
    error_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Fetched articles
CREATE TABLE IF NOT EXISTS net_articles (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    source_id TEXT NOT NULL REFERENCES net_sources(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    snippet TEXT,
    author TEXT,
    image_url TEXT,             -- lead image URL, loaded by the browser from the publisher
    published_at TIMESTAMP,
    fetched_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    content_hash TEXT NOT NULL,  -- SHA256 of URL for dedup
    fingerprint TEXT NOT NULL,   -- SHA256 of (title + first 500 chars) for content dedup
    interest_score REAL NOT NULL DEFAULT 0.0,
    matched_interests TEXT[]    -- which interest keywords matched
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_net_articles_url_hash ON net_articles(content_hash);
CREATE INDEX IF NOT EXISTS idx_net_articles_published ON net_articles(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_net_articles_interest ON net_articles(interest_score DESC);
CREATE INDEX IF NOT EXISTS idx_net_articles_source ON net_articles(source_id);

-- Articles we have seen and later purged, kept only as a dedup marker so a
-- feed that re-serves an old item cannot bring it back as new (or unread).
-- ~60 bytes a row against ~1 KB for the article it replaces.
CREATE TABLE IF NOT EXISTS net_article_tombstones (
    content_hash TEXT PRIMARY KEY,
    purged_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Read state for articles (per-user). READ and SAVED are independent: reading
-- an article you saved leaves it saved (both used to be one exclusive `state`,
-- so a swipe over a saved article quietly destroyed the save).
CREATE TABLE IF NOT EXISTS net_read_state (
    user_id TEXT NOT NULL REFERENCES net_users(id) ON DELETE CASCADE DEFAULT 'default',
    article_id TEXT NOT NULL REFERENCES net_articles(id) ON DELETE CASCADE,
    state TEXT NOT NULL DEFAULT 'unread' CHECK (state IN ('unread', 'read')),
    saved INTEGER NOT NULL DEFAULT 0 CHECK (saved IN (0, 1)),
    read_at TIMESTAMP,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, article_id)
);

-- The read_state primary key leads with user_id, so lookups by article_id
-- (cascade, retention) had no index and scanned the table per row. (Declared
-- after the table: before it, a fresh database failed to initialise.)
CREATE INDEX IF NOT EXISTS idx_net_read_state_article ON net_read_state(article_id);

-- User interest profiles (per-user keyword overrides)
CREATE TABLE IF NOT EXISTS net_user_interests (
    user_id TEXT NOT NULL REFERENCES net_users(id) ON DELETE CASCADE DEFAULT 'default',
    interest_id TEXT NOT NULL REFERENCES net_interests(id) ON DELETE CASCADE,
    weight_override REAL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    PRIMARY KEY (user_id, interest_id)
);

-- Interest keywords
CREATE TABLE IF NOT EXISTS net_interests (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    keyword TEXT NOT NULL UNIQUE,
    weight REAL NOT NULL DEFAULT 1.0,
    category TEXT
);

-- Insert Scott's initial interests
INSERT OR IGNORE INTO net_interests (keyword, weight, category) VALUES
    ('large language model', 1.0, 'ai'),
    ('LLM', 0.9, 'ai'),
    ('transformer', 0.8, 'ai'),
    ('fine-tuning', 0.9, 'ai'),
    ('LoRA', 0.9, 'ai'),
    ('MLX', 0.8, 'ai'),
    ('local model', 0.9, 'ai'),
    ('open source AI', 0.9, 'ai'),
    ('Anthropic', 0.7, 'ai'),
    ('Claude', 0.7, 'ai'),
    ('OpenAI', 0.6, 'ai'),
    ('GPT', 0.6, 'ai'),
    ('oMLX', 0.8, 'ai'),
    ('MCP', 0.8, 'ai'),
    ('Model Context Protocol', 0.8, 'ai'),
    ('agent', 0.7, 'ai'),
    ('AI agent', 0.8, 'ai'),
    ('reinforcement learning', 0.7, 'ai'),
    ('embedding', 0.6, 'ai'),
    ('RAG', 0.7, 'ai'),
    ('retrieval augmented', 0.7, 'ai'),
    ('vector database', 0.6, 'ai'),
    ('Bitcoin', 1.0, 'crypto'),
    ('Lightning Network', 0.8, 'crypto'),
    ('cryptocurrency', 0.7, 'crypto'),
    ('blockchain', 0.6, 'crypto'),
    ('Satoshi', 0.6, 'crypto'),
    ('Ethereum', 0.5, 'crypto'),
    ('robot', 0.8, 'robotics'),
    ('robotics', 0.9, 'robotics'),
    ('Raspberry Pi', 0.8, 'robotics'),
    ('mecanum', 0.7, 'robotics'),
    ('autonomous', 0.7, 'robotics'),
    ('SLAM', 0.7, 'robotics'),
    ('ROS', 0.6, 'robotics'),
    ('Brisbane Lions', 0.9, 'afl'),
    ('AFL', 0.6, 'afl'),
    ('TypeScript', 0.5, 'programming'),
    ('Rust', 0.5, 'programming'),
    ('Node.js', 0.5, 'programming'),
    ('PostgreSQL', 0.5, 'programming'),
    ('Docker', 0.4, 'programming'),
    ('M4 Max', 0.7, 'hardware'),
    ('Mac Studio', 0.6, 'hardware'),
    ('Apple Silicon', 0.7, 'hardware'),
    ('Australia tech', 0.5, 'local'),
    ('Melbourne startup', 0.5, 'local'),
    ('Masters AI', 0.5, 'personal'),
    ('consulting', 0.4, 'business'),
    ('startup', 0.5, 'business'),
    ('politics', 0.8, 'politics'),
    ('election', 0.8, 'politics'),
    ('parliament', 0.7, 'politics'),
    ('senate', 0.7, 'politics'),
    ('congress', 0.6, 'politics'),
    ('legislation', 0.6, 'politics'),
    ('government', 0.6, 'politics'),
    ('democracy', 0.5, 'politics'),
    ('voting', 0.5, 'politics'),
    ('Labor', 0.7, 'politics'),
    ('Liberal Party', 0.7, 'politics'),
    ('Greens', 0.6, 'politics'),
    ('minister', 0.5, 'politics'),
    ('prime minister', 0.7, 'politics'),
    ('president', 0.6, 'politics'),
    ('Trump', 0.5, 'politics'),
    ('Dutton', 0.6, 'politics'),
    ('Albanese', 0.6, 'politics'),
    ('budget', 0.5, 'politics'),
    ('tariff', 0.5, 'politics'),
    ('trade war', 0.5, 'politics'),
    ('policy', 0.4, 'politics'),
    -- Security
    ('cybersecurity', 0.8, 'security'),
    ('infosec', 0.8, 'security'),
    ('vulnerability', 0.9, 'security'),
    ('zero-day', 0.9, 'security'),
    ('cve-', 0.9, 'security'),
    ('exploit', 0.8, 'security'),
    ('ransomware', 0.9, 'security'),
    ('malware', 0.8, 'security'),
    ('breach', 0.6, 'security'),
    ('phishing', 0.6, 'security'),
    ('penetration test', 0.7, 'security'),
    ('reverse engineering', 0.8, 'security'),
    -- AI and local inference
    ('quantization', 0.9, 'ai'),
    ('gguf', 0.9, 'ai'),
    ('llama.cpp', 0.9, 'ai'),
    ('inference', 0.6, 'ai'),
    ('diffusion', 0.6, 'ai'),
    ('agentic', 0.7, 'ai'),
    ('mixture of experts', 0.7, 'ai'),
    ('distillation', 0.6, 'ai'),
    ('nvidia', 0.6, 'ai'),
    ('gpu', 0.5, 'ai'),
    ('benchmark', 0.5, 'ai'),
    -- 3D printing
    ('3d printing', 1.0, '3dprinting'),
    ('3d printer', 1.0, '3dprinting'),
    ('filament', 0.8, '3dprinting'),
    ('prusa', 0.8, '3dprinting'),
    ('bambu lab', 0.7, '3dprinting'),
    ('additive manufacturing', 0.7, '3dprinting'),
    ('slicer', 0.5, '3dprinting'),
    -- Chess
    ('chess', 1.0, 'chess'),
    ('grandmaster', 0.8, 'chess'),
    ('carlsen', 0.8, 'chess'),
    ('lichess', 0.7, 'chess'),
    ('sicilian', 0.5, 'chess'),
    -- Science
    ('physics', 0.8, 'science'),
    ('quantum', 0.7, 'science'),
    ('neuroscience', 0.8, 'science'),
    ('astronomy', 0.7, 'science'),
    ('chemistry', 0.6, 'science'),
    ('biology', 0.5, 'science'),
    ('peer-reviewed', 0.6, 'science'),
    -- World and US politics
    ('geopolitics', 0.7, 'politics'),
    ('sanctions', 0.6, 'politics'),
    ('nato', 0.6, 'politics'),
    ('ukraine', 0.6, 'politics'),
    ('supreme court', 0.7, 'politics'),
    ('white house', 0.7, 'politics'),
    ('republican', 0.6, 'politics'),
    ('democrat', 0.6, 'politics'),
    ('referendum', 0.6, 'politics'),
    ('high court', 0.6, 'politics'),
    -- Robotics and homelab
    ('humanoid', 0.8, 'robotics'),
    ('quadruped', 0.7, 'robotics'),
    ('drone', 0.6, 'robotics'),
    ('self-hosted', 0.6, 'programming'),
    ('homelab', 0.6, 'programming'),
    -- Crypto
    ('stablecoin', 0.6, 'crypto'),
    ('self-custody', 0.6, 'crypto'),
    ('hardware wallet', 0.6, 'crypto'),
    ('halving', 0.5, 'crypto');

-- Insert initial sources
INSERT OR IGNORE INTO net_sources (id, source_type, label, config) VALUES
    ('hackernews', 'hackernews', 'Hacker News', '{"limit": 30}'),
    ('reddit-machinelearning', 'reddit', 'r/MachineLearning', '{"subreddit": "MachineLearning", "limit": 25}'),
    ('reddit-localllama', 'reddit', 'r/LocalLLaMA', '{"subreddit": "LocalLLaMA", "limit": 25}'),
    ('reddit-omlx', 'reddit', 'r/omlx', '{"subreddit": "omlx", "limit": 30}'),
    ('reddit-artificial', 'reddit', 'r/Artificial', '{"subreddit": "Artificial", "limit": 25}'),
    ('reddit-bitcoin', 'reddit', 'r/Bitcoin', '{"subreddit": "Bitcoin", "limit": 25}'),
    ('reddit-robotics', 'reddit', 'r/robotics', '{"subreddit": "robotics", "limit": 25}'),
    ('reddit-politics', 'reddit', 'r/politics', '{"subreddit": "politics", "limit": 25}'),
    ('reddit-auspol', 'reddit', 'r/AustralianPolitics', '{"subreddit": "AustralianPolitics", "limit": 25}'),
    ('rss-arxiv-csai', 'rss', 'arXiv CS.AI', '{"url": "https://rss.arxiv.org/rss/cs.AI", "limit": 20}'),
    ('rss-arxiv-cscl', 'rss', 'arXiv CS.CL', '{"url": "https://rss.arxiv.org/rss/cs.CL", "limit": 20}'),
    ('rss-arxiv-cslg', 'rss', 'arXiv CS.LG', '{"url": "https://rss.arxiv.org/rss/cs.LG", "limit": 20}'),
    ('rss-arxiv-csro', 'rss', 'arXiv CS.RO', '{"url": "https://rss.arxiv.org/rss/cs.RO", "limit": 20}'),
    ('rss-schneier', 'rss', 'Schneier on Security', '{"url": "https://www.schneier.com/feed/atom/", "limit": 10}'),
    ('rss-simonw', 'rss', 'Simon Willison', '{"url": "https://simonwillison.net/atom/everything/", "limit": 10}'),
    ('rss-abc-politics', 'rss', 'ABC News Politics', '{"url": "https://www.abc.net.au/news/feed/51120/rss.xml", "limit": 15}'),
    ('rss-guardian-au', 'rss', 'The Guardian Australia', '{"url": "https://www.theguardian.com/australia-news/rss", "limit": 15}'),
    -- Curated additions (Dec 2026): security, AI, 3D printing, chess, science, world/AU/US politics
    ('reddit-claudeai', 'reddit', 'r/ClaudeAI', '{"subreddit": "ClaudeAI", "limit": 30}'),
    ('reddit-openai', 'reddit', 'r/OpenAI', '{"subreddit": "OpenAI", "limit": 30}'),
    ('reddit-llmdevs', 'reddit', 'r/LLMDevs', '{"subreddit": "LLMDevs", "limit": 30}'),
    ('reddit-stablediffusion', 'reddit', 'r/StableDiffusion', '{"subreddit": "StableDiffusion", "limit": 30}'),
    ('reddit-deeplearning', 'reddit', 'r/deeplearning', '{"subreddit": "deeplearning", "limit": 30}'),
    ('reddit-netsec', 'reddit', 'r/netsec', '{"subreddit": "netsec", "limit": 30}'),
    ('reddit-cybersecurity', 'reddit', 'r/cybersecurity', '{"subreddit": "cybersecurity", "limit": 30}'),
    ('reddit-blueteamsec', 'reddit', 'r/blueteamsec', '{"subreddit": "blueteamsec", "limit": 30}'),
    ('reddit-reverseengineering', 'reddit', 'r/ReverseEngineering', '{"subreddit": "ReverseEngineering", "limit": 30}'),
    ('reddit-malware', 'reddit', 'r/malware', '{"subreddit": "malware", "limit": 30}'),
    ('reddit-3dprinting', 'reddit', 'r/3Dprinting', '{"subreddit": "3Dprinting", "limit": 30}'),
    ('reddit-functionalprint', 'reddit', 'r/functionalprint', '{"subreddit": "functionalprint", "limit": 30}'),
    ('reddit-chess', 'reddit', 'r/chess', '{"subreddit": "chess", "limit": 30}'),
    ('reddit-science', 'reddit', 'r/science', '{"subreddit": "science", "limit": 30}'),
    ('reddit-everythingscience', 'reddit', 'r/EverythingScience', '{"subreddit": "EverythingScience", "limit": 30}'),
    ('reddit-worldnews', 'reddit', 'r/worldnews', '{"subreddit": "worldnews", "limit": 30}'),
    ('reddit-geopolitics', 'reddit', 'r/geopolitics', '{"subreddit": "geopolitics", "limit": 30}'),
    ('reddit-neutralpolitics', 'reddit', 'r/NeutralPolitics', '{"subreddit": "NeutralPolitics", "limit": 30}'),
    ('reddit-australia', 'reddit', 'r/Australia', '{"subreddit": "Australia", "limit": 30}'),
    ('rss-openai-news', 'rss', 'OpenAI News', '{"url": "https://openai.com/news/rss.xml", "limit": 25}'),
    ('rss-google-ai', 'rss', 'Google AI Blog', '{"url": "https://blog.google/technology/ai/rss/", "limit": 20}'),
    ('rss-huggingface', 'rss', 'Hugging Face Blog', '{"url": "https://huggingface.co/blog/feed.xml", "limit": 20}'),
    ('rss-the-gradient', 'rss', 'The Gradient', '{"url": "https://thegradient.pub/rss/", "limit": 15}'),
    ('rss-interconnects', 'rss', 'Interconnects', '{"url": "https://www.interconnects.ai/feed", "limit": 15}'),
    ('rss-latent-space', 'rss', 'Latent Space', '{"url": "https://www.latent.space/feed", "limit": 15}'),
    ('rss-import-ai', 'rss', 'Import AI', '{"url": "https://importai.substack.com/feed", "limit": 10}'),
    ('rss-lilian-weng', 'rss', 'Lilian Weng', '{"url": "https://lilianweng.github.io/index.xml", "limit": 10}'),
    ('rss-krebs', 'rss', 'Krebs on Security', '{"url": "https://krebsonsecurity.com/feed/", "limit": 15}'),
    ('rss-the-record', 'rss', 'The Record', '{"url": "https://therecord.media/feed", "limit": 20}'),
    ('rss-sans-isc', 'rss', 'SANS ISC', '{"url": "https://isc.sans.edu/rssfeed.xml", "limit": 15}'),
    ('rss-project-zero', 'rss', 'Project Zero', '{"url": "https://googleprojectzero.blogspot.com/feeds/posts/default", "limit": 10}'),
    ('rss-dfir-report', 'rss', 'The DFIR Report', '{"url": "https://thedfirreport.com/feed/", "limit": 10}'),
    ('rss-risky-business', 'rss', 'Risky Business', '{"url": "https://risky.biz/feeds/risky-business-news/", "limit": 20}'),
    ('rss-hackaday', 'rss', 'Hackaday', '{"url": "https://hackaday.com/blog/feed/", "limit": 20}'),
    ('rss-prusa-blog', 'rss', 'Prusa Blog', '{"url": "https://blog.prusaprinters.org/feed/", "limit": 15}'),
    ('rss-bambu-blog', 'rss', 'Bambu Lab Blog', '{"url": "https://blog.bambulab.com/feed/", "limit": 15}'),
    ('rss-chesscom-news', 'rss', 'Chess.com News', '{"url": "https://www.chess.com/rss/news", "limit": 20}'),
    ('rss-week-in-chess', 'rss', 'The Week in Chess', '{"url": "https://theweekinchess.com/twic-rss-feed", "limit": 15}'),
    ('rss-quanta', 'rss', 'Quanta Magazine', '{"url": "https://www.quantamagazine.org/feed/", "limit": 15}'),
    ('rss-nature', 'rss', 'Nature', '{"url": "https://www.nature.com/nature.rss", "limit": 20}'),
    ('rss-new-scientist', 'rss', 'New Scientist', '{"url": "https://www.newscientist.com/feed/home/", "limit": 20}'),
    ('rss-ars-science', 'rss', 'Ars Technica Science', '{"url": "https://feeds.arstechnica.com/arstechnica/science", "limit": 15}'),
    ('rss-guardian-world', 'rss', 'The Guardian World', '{"url": "https://www.theguardian.com/world/rss", "limit": 20}'),
    ('rss-guardian-us-politics', 'rss', 'The Guardian US Politics', '{"url": "https://www.theguardian.com/us-news/us-politics/rss", "limit": 20}'),
    ('rss-bbc-world', 'rss', 'BBC World', '{"url": "https://feeds.bbci.co.uk/news/world/rss.xml", "limit": 20}'),
    ('rss-nyt-politics', 'rss', 'NYT Politics', '{"url": "https://rss.nytimes.com/services/xml/rss/nyt/Politics.xml", "limit": 20}'),
    ('rss-al-jazeera', 'rss', 'Al Jazeera', '{"url": "https://www.aljazeera.com/xml/rss/all.xml", "limit": 20}'),
    ('rss-abc-top', 'rss', 'ABC News Top Stories', '{"url": "https://www.abc.net.au/news/feed/45910/rss.xml", "limit": 20}'),
    ('rss-guardian-au-politics', 'rss', 'The Guardian Australian Politics', '{"url": "https://www.theguardian.com/australia-news/australian-politics/rss", "limit": 20}'),
    ('rss-inside-story', 'rss', 'Inside Story', '{"url": "https://insidestory.org.au/feed/", "limit": 10}'),
    ('rss-ars-technica', 'rss', 'Ars Technica', '{"url": "https://feeds.arstechnica.com/arstechnica/index", "limit": 20}'),
    ('rss-lobsters', 'rss', 'Lobsters', '{"url": "https://lobste.rs/rss", "limit": 20}'),
    ('rss-ieee-robotics', 'rss', 'IEEE Spectrum Robotics', '{"url": "https://spectrum.ieee.org/feeds/topic/robotics.rss", "limit": 15}');

-- Article dedup log (for debugging)
CREATE TABLE IF NOT EXISTS net_dedup_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    article_id TEXT REFERENCES net_articles(id),
    duplicate_of TEXT REFERENCES net_articles(id),
    reason TEXT NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
