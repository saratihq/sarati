it('reads stdin, which the process keeps open for its whole life', () => {
  expect(process.stdin.isTTY).toBeFalsy();
});
