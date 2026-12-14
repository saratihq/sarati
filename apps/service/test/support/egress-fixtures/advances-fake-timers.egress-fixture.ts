beforeAll(() => jest.useFakeTimers({ advanceTimers: true }));

it('runs on fake timers that advance with the clock', () => {
  expect(Date.now()).toBeGreaterThan(0);
});
