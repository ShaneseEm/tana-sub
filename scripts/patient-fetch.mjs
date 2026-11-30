// For the test scripts only: the API now really applies its limits (sign-up 10 a minute per address, sign-in 10 a
// minute, ...), and a full test run signs up many teams from this one computer. With this imported, a request that is
// answered 429 waits as long as Retry-After says and is sent again (up to 3 times), like a polite client.
//   import "./patient-fetch.mjs";   (first import of the script)
const plain = globalThis.fetch;
globalThis.fetch = async function patientFetch(input, init) {
  for (let i = 0; ; i++) {
    const res = await plain(input, init);
    if (res.status !== 429 || i >= 3) return res;
    const wait = (Number(res.headers.get("retry-after")) || 20) * 1000 + 300;
    if (wait > 70_000) return res; // an hourly limit: waiting would not help a test run
    await new Promise((r) => setTimeout(r, wait));
  }
};
