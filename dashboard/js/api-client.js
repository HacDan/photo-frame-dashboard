// Shared JSON client for the two live list screens. It sends changes one at a time,
// in order, so fast taps do not race each other.
export function createJsonClient(path, headersFor, onData, fallbackError) {
  var chain = Promise.resolve();

  function request(method, body) {
    var opts = {
      method: method,
      cache: 'no-store',
      headers: headersFor(body ? { 'Content-Type': 'application/json' } : {})
    };
    if (body) opts.body = JSON.stringify(body);
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var error = new Error((data && data.error) || fallbackError || 'Could not reach the list.');
          error.status = res.status;
          throw error;
        }
        return data;
      });
    });
  }

  function mutate(body) {
    var run = function () {
      return request('POST', body).then(function (data) {
        if (onData) onData(data);
        return data;
      });
    };
    var next = chain.then(run, run);
    chain = next.catch(function () {});
    return next;
  }

  return { read: function () { return request('GET'); }, mutate: mutate };
}
