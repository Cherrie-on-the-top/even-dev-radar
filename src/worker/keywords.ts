// Search terms. MAIN runs daily; WEEKLY only on Monday (lower-yield terms).
// "even hub" alone matches ~7k EventHub repos on GitHub (54% noise in the first backfill).
// A bare @name is a user qualifier for GitHub search (422), so it stays quoted.
export const MAIN_KEYWORDS = ['"even realities"', '"even g2"', 'evenhub', '"even hub" NOT event NOT events', '"@evenrealities"', 'even_hub_sdk'];
export const WEEKLY_KEYWORDS = ['"even g1"', '"even r1"', '"even terminal"', '.ehpk'];
export const REDDIT_HOME = 'EvenRealities';
export const REDDIT_SUBS = ['smartglasses', 'augmentedreality', 'ClaudeAI', 'LocalLLaMA'];
export const REDDIT_QUERY = '"even g2" OR "even realities"';
export const HN_QUERIES = ['"even realities"', '"even g2"'];
export const CODE_SEARCH_QUERY = '"@evenrealities/even_hub_sdk" extension:ts extension:js extension:tsx extension:jsx';
export const UA = 'even-dev-radar/0.1 (+https://glasses.haoli-agi.com)';
