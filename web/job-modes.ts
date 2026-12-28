import { FETCH_IMAGE, HOME_IMAGES, PYTHON_IMAGE, RATTLE_IMAGE } from '../src/images.js';
import type { PublicOffer } from './format.js';

/** The jobs the rent form can start. */
export type JobMode = 'python' | 'rattle' | 'fetch' | 'home';

/**
 * Whether an offer takes a Rattle job. Both halves must be there: the image, which is what the door
 * checks a named offer against, and `prove` in its rattle list, which is what says the host proves.
 * An offer may carry either without the other, and the CLI asks for both the same way (runsJob).
 */
export const takesRattle = (o: Pick<PublicOffer, 'images' | 'rattle'>): boolean =>
  o.images.includes(RATTLE_IMAGE) && o.rattle?.includes('prove') === true;

/**
 * The jobs the rent form offers on an offer, in the order it shows them. An offer that does not say
 * which images it runs is a v1 host: fetch only. Empty when the offer lists no job this page can
 * start, which the form says instead of falling back to a job the door would refuse.
 */
export function jobModes(o: Pick<PublicOffer, 'images' | 'rattle'>): JobMode[] {
  const modes: JobMode[] = [];
  if (o.images.includes(PYTHON_IMAGE)) modes.push('python');
  if (takesRattle(o)) modes.push('rattle');
  if (o.images.includes(FETCH_IMAGE) || o.images.length === 0) modes.push('fetch');
  if (HOME_IMAGES.some((image) => o.images.includes(image))) modes.push('home');
  return modes;
}
