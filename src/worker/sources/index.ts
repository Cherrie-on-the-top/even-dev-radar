import { discordRunners } from './discord';
import { ghRunners } from './github';
import { hnRunners } from './hn';
import { npmRunners } from './npm';
import { redditRunners } from './reddit';
import type { TaskRunner } from './types';

// Every task kind seedDaily or a source can enqueue must have an entry here.
export const runners: Record<string, TaskRunner> = { ...ghRunners, ...npmRunners, ...redditRunners, ...hnRunners, ...discordRunners };
