/**
 * @repo/codegraph
 *
 * The `CodeGraph` port (from `@repo/core`), implemented by {@link SdkCodeGraph}:
 * CodeGraph (`@colbymchenry/codegraph`, MIT) driven in process. It indexes a
 * checked-out repo and answers blast-radius (`impact`) queries — the backing for
 * the reviewer's impact-zone tool. See that module's doc comment for the
 * measured recall.
 */
export const PACKAGE_NAME = '@repo/codegraph';

export {
  SdkCodeGraph,
  type SdkCodeGraphOptions,
  type SdkLoader,
} from './sdk-codegraph.js';
export { CodeGraphError } from './errors.js';
export {
  createTsResolver,
  type TsCallerHit,
  type TsResolveOutcome,
  type TsResolver,
  type TsResolverOptions,
} from './ts-resolver.js';
export { unionTsCallers } from './union.js';
