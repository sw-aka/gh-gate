/** A daemon-owned API client bound to one credential for the awaited operation. */
export type CredentialScope<Api> = <T>(work: (boundApi: Api) => Promise<T>, beforeCredential?: () => Promise<void>) => Promise<T>;

/** Factories may explicitly inject an offline API; production supplies a real scope. */
export function credentialScope<Api>(api: Api, withCredential?: CredentialScope<Api>): CredentialScope<Api> {
  if (withCredential) return withCredential;
  // This is only the dependency-injection path, never recovery from a scope failure.
  return async (work, beforeCredential) => {
    await beforeCredential?.();
    return work(api);
  };
}
