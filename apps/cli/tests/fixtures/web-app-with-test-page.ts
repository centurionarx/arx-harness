/**
 * The shipped web-app plugin serving the page file named by
 * `ARX_TEST_PAGE_FILE`, so a test that speaks only to the API runs on a tree
 * whose browser page is not built.
 */

import { internals } from '@arx-ai/arx-web-app'

internals.resolveDistIndex = () => {
  const page = process.env.ARX_TEST_PAGE_FILE
  if (page === undefined) throw new Error('ARX_TEST_PAGE_FILE is not set')
  return page
}

export { apply, Config, inject, name } from '@arx-ai/arx-web-app'
