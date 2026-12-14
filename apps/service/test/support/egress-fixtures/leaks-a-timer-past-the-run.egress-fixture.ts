import { dialOutside } from './dial';

it('leaves behind a timer that would dial long after the run is over', () => {
  setTimeout(() => void dialOutside(), 30_000);
});
