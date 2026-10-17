import { describe, expect, it } from 'vitest';
import corrections from '../routine/corrections.json';
import samples from '../routine/samples.json';
import taxonomy from '../routine/taxonomy-v1.json';

type Primary = { zh: string; en: string; scenes: { id: string; zh: string; en: string }[] };
const primaries = taxonomy.primaries as Record<string, Primary>;
const allTags = Object.values(taxonomy.tags as Record<string, string[]>).flat();
const scenes = (p: string) => primaries[p].scenes.map((s) => s.id);

describe('routine files', () => {
  it('taxonomy v1 has the seven primaries, bilingual names, and tags as group:value strings', () => {
    expect(taxonomy.version).toBe('v1');
    expect(Object.keys(primaries).sort()).toEqual(['off-topic', 'platform', 'to-agent', 'to-people', 'to-self', 'to-world', 'unsure']);
    for (const p of Object.values(primaries)) {
      expect(p.zh).toBeTruthy();
      expect(p.en).toBeTruthy();
      for (const s of p.scenes) expect(s.zh && s.en && s.id).toBeTruthy();
    }
    expect(Object.keys(taxonomy.tags).sort()).toEqual(['cap', 'replaces', 'rhythm', 'uses']);
    for (const t of allTags) expect(t).toMatch(/^(replaces|rhythm|cap|uses):[a-z_]+$/);
  });

  it('every sample uses a known primary, scene and tags', () => {
    expect(samples.samples).toHaveLength(10);
    for (const s of samples.samples) {
      expect(primaries).toHaveProperty(s.expected.primary);
      if (s.expected.scene) expect(scenes(s.expected.primary)).toContain(s.expected.scene);
      for (const t of s.expected.tags) expect(allTags).toContain(t);
    }
  });

  it('every correction uses a known primary and scene', () => {
    for (const c of Object.values(corrections as Record<string, { primary: string; scene?: string | null }>)) {
      expect(primaries).toHaveProperty(c.primary);
      if (c.scene) expect(scenes(c.primary)).toContain(c.scene);
    }
  });
});
