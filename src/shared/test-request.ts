// A harmless request for trying gh-gate out: it goes through the same socket, page and decision as
// any other request, and approving it does nothing. It never contacts GitHub.

export const TEST_REQUEST = 'gate.test';
export const TEST_REQUEST_TITLE = 'Test request';
/** Shown where other requests name a repository. Nothing is read from or written to it. */
export const TEST_REQUEST_REPO = 'gh-gate/test-request';
