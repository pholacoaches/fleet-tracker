// FleetDesk — error monitoring (Sentry), shared by index.html, driver.html
// and accept.html.
//
// Loaded in <head> straight after sentry.bundle.min.js (self-hosted copy of
// @sentry/browser 10.73.0, errors-only bundle) and BEFORE every other script,
// so the global error handlers are in place while the page scripts run.
//
// What it does:
//   • Sentry.init — errors only. No performance tracing, no session replay,
//     no release-health sessions, no breadcrumbs, no PII.
//   • beforeSend scrub — strips query strings and URL hashes (driver codes and
//     password-reset tokens live there), drops request headers other than the
//     browser's User-Agent, and masks tokens, keys, e-mail addresses, driver
//     codes, plates, long digit runs and data: URIs inside any message text.
//   • fetch wrapper — every Supabase / Worker response that is not 2xx becomes
//     a Sentry error carrying ONLY method, shortened path and status, except
//     the expected user mistakes listed above reportFail().
//   • window.FleetDesk helpers — setTenant(id), reportError(msg, extra) and the
//     console test hook testSentry() (see README section "Error monitoring").
//
// Bump FLEETDESK_RELEASE together with the sw.js cache name on every deploy —
// the release is what ties each Sentry error to a build.
//
// Any change here needs a sw.js cache bump, or the service worker will keep
// serving the previous copy to installed clients.
(function(){
  'use strict';

  var FLEETDESK_RELEASE='fleetdesk-v109';
  var DSN='https://7415a2ef1c96f2c4907c7b4c958541f4@o4512041337618432.ingest.de.sentry.io/4512041379758160';
  var PAGE=/driver\.html$/i.test(location.pathname)?'driver'
    :/accept\.html$/i.test(location.pathname)?'accept'
    :'dashboard';
  var ENV=(/^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname)||location.protocol==='file:')?'local':'production';
  // Only calls to these hosts are watched by the fetch wrapper.
  var API_HOSTS=/(\.supabase\.co|\.workers\.dev)$/i;

  // ── Scrub helpers ──────────────────────────────────────────────────────────
  // Everything after ? or # is dropped from any URL-like string.
  function cleanUrl(u){return typeof u==='string'?u.replace(/[?#][\s\S]*$/,''):u;}

  // Applied to every free-text field that leaves the app. Order matters: the
  // JWT / key / e-mail patterns run before the generic digit-run mask.
  var SCRUB=[
    [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,'[jwt]'],
    [/\bsb_(?:publishable|secret)_[A-Za-z0-9_-]+/g,'[key]'],
    [/\bdata:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+\/=]+/gi,'[data-uri]'],
    [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,'[email]'],
    [/(^|[^A-Za-z0-9])[A-Z]{3}-(?:\d{4}|[A-HJ-NP-Z2-9]{8})(?![A-Za-z0-9])/g,'$1[driver-code]'], // driver codes, old + new format; SB-5a-3c: not touching a letter or digit (so a code next to _ is caught too), no lookbehind (older iPhones)
    [/\b[A-Z]{2,3}\s?\d{3,6}(?:[\s-]?\d{3})?\s?(?:[A-Z]{2}\b)?/g,'[plate]'], // SA plate shapes: CA 123-456, ND 123456, ABC 123 GP
    [/\b[A-Z]{2}\d{2}[A-Z]{2,4}\b/g,'[plate]'], // B-101: today's shape, AB12CDGP
    [/\d[\d\s-]{4,}\d/g,'[number]']                          // phones, odometers, dates
  ];
  function scrubText(s){
    if(typeof s!=='string')return s;
    for(var i=0;i<SCRUB.length;i++)s=s.replace(SCRUB[i][0],SCRUB[i][1]);
    return s;
  }
  // Only flat string / number / boolean values survive; strings are scrubbed.
  function scrubExtra(obj){
    var out={};
    if(!obj||typeof obj!=='object')return out;
    Object.keys(obj).forEach(function(k){
      var v=obj[k];
      if(typeof v==='string')out[k]=scrubText(v).slice(0,200);
      else if(typeof v==='number'||typeof v==='boolean')out[k]=v;
    });
    return out;
  }

  // beforeSend: last gate before the event leaves the browser.
  function scrubEvent(event){
    try{
      // Page URL without query / hash. Keep only the User-Agent header (Sentry
      // uses it for the browser / OS columns) — Referer etc. are dropped.
      if(event.request){
        var ua=event.request.headers&&event.request.headers['User-Agent'];
        event.request={url:cleanUrl(event.request.url)};
        if(ua)event.request.headers={'User-Agent':ua};
      }
      if(event.transaction)event.transaction=cleanUrl(event.transaction);
      delete event.user;
      delete event.server_name;
      delete event.breadcrumbs;
      if(event.message)event.message=scrubText(event.message);
      if(event.logentry){
        event.logentry.message=scrubText(event.logentry.message);
        delete event.logentry.params;
      }
      var values=event.exception&&event.exception.values;
      if(Array.isArray(values))values.forEach(function(v){
        if(v.value)v.value=scrubText(v.value);
        var frames=v.stacktrace&&v.stacktrace.frames;
        if(Array.isArray(frames))frames.forEach(function(f){
          if(f.filename)f.filename=cleanUrl(f.filename);
          if(f.abs_path)f.abs_path=cleanUrl(f.abs_path);
          if(f.module)f.module=cleanUrl(f.module);
          delete f.vars;
        });
      });
      if(event.extra)event.extra=scrubExtra(event.extra);
      if(event.contexts){
        // Keep device / browser / os (derived from the UA). Nothing app-specific
        // is ever attached as a context, so anything else is dropped.
        var keep={};
        ['browser','os','device','trace'].forEach(function(k){if(event.contexts[k])keep[k]=event.contexts[k];});
        event.contexts=keep;
      }
    }catch(e){
      // A scrub failure must never leak the unscrubbed event — drop it.
      return null;
    }
    return event;
  }

  // ── Init ───────────────────────────────────────────────────────────────────
  var S=window.Sentry;
  var ready=!!(S&&typeof S.init==='function');
  if(ready){
    S.init({
      dsn:DSN,
      release:FLEETDESK_RELEASE,
      environment:ENV,
      sendDefaultPii:false,
      sampleRate:1,
      maxBreadcrumbs:0,
      beforeBreadcrumb:function(){return null;},
      beforeSend:scrubEvent,
      // Drop the breadcrumb recorder (console / fetch / DOM trails would carry
      // response bodies and clicked-element text) and release-health sessions.
      integrations:function(defaults){
        return defaults.filter(function(i){return i.name!=='Breadcrumbs'&&i.name!=='BrowserSession';});
      },
      ignoreErrors:[
        'Not signed in',                       // authToken(): deliberate redirect-to-login path
        'ResizeObserver loop',                 // benign browser layout notice
        /^Script error\.?$/                    // opaque cross-origin script error, no detail to act on
      ],
      denyUrls:[
        /extensions\//i,/^chrome:\/\//i,/^chrome-extension:\/\//i,/^moz-extension:\/\//i,/^safari(-web)?-extension:\/\//i
      ],
      initialScope:{tags:{page:PAGE}}
    });
  }else{
    try{console.warn('[FleetDesk] Sentry SDK not loaded — error monitoring is off for this page load');}catch(e){}
  }

  // ── Failed API responses ───────────────────────────────────────────────────
  // Path only, at most 4 segments, UUID segments masked. Examples:
  //   /rest/v1/vehicles            /rest/v1/rpc/driver_page_init
  //   /storage/v1/object/sign      /auth/v1/token        /ai/dashboard
  function shortPath(url){
    var path;
    try{path=new URL(url,location.href).pathname;}catch(e){return '[unparseable]';}
    var segs=path.split('/').filter(Boolean).slice(0,4).map(function(s){
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)?':id':s;
    });
    return '/'+segs.join('/');
  }
  function hostOf(url){try{return new URL(url,location.href).hostname;}catch(e){return '';}}

  function reportHttp(method,url,status){
    if(!ready)return;
    var target=/\.workers\.dev$/i.test(hostOf(url))?'worker':'supabase';
    var path=shortPath(url);
    S.withScope(function(scope){
      scope.setLevel('error');
      scope.setTag('target',target);
      scope.setTag('http_status',String(status));
      scope.setTag('endpoint',path);
      scope.setFingerprint(['http-fail',target,method,path,String(status)]);
      S.captureMessage(target+' '+method+' '+path+' returned '+status);
    });
  }

  // Expected user mistakes are not app faults and are not reported:
  //   • Supabase Auth refusals below, matched on GoTrue's error_code — wrong
  //     password, weak / same password, used or expired link, dead session.
  //     refresh_token_already_used is NOT here on purpose: it can mean a
  //     stolen refresh token was replayed, so it is still reported.
  //   • Worker 429s — the Worker already reports its own throttling.
  //   • Worker /users/invite 400 / 409 — bad name / email, email already has
  //     a login; the form shows the reason.
  //   • Worker /ai/dashboard + /ai/compliance 403 — the role refusal (job 2):
  //     a Viewer, or a stale role in an old tab; the page shows the reason and
  //     re-checks the role.
  //   • Worker /driver/* 503 — the "busy" answer: the Worker already reports
  //     the outage itself, so it is not reported once more per driver (B-81).
  //   • Worker /driver/submit 409 — the "Already received" repeat (SB-4c): the
  //     driver page shows its own screen; nothing is wrong.
  // Everything else — including Supabase Auth 429s, RLS 403s and driver-code
  // refusals — is still reported.
  var EXPECTED_AUTH_CODES={
    invalid_credentials:1,weak_password:1,same_password:1,otp_expired:1,
    refresh_token_not_found:1,session_not_found:1,session_expired:1
  };
  function isExpectedWorkerFail(path,status){
    if(status===429)return true;
    if(status===503&&path.indexOf('/driver/')===0)return true;
    if(status===409&&path==='/driver/submit')return true;
    if(status===403&&(path==='/ai/dashboard'||path==='/ai/compliance'))return true;
    return path==='/users/invite'&&(status===400||status===409);
  }
  // Reads a COPY of the reply body so the caller's own res.json() still works.
  // Anything unreadable is reported as before.
  function reportUnlessExpectedAuth(res,method,url){
    var copy;
    try{copy=res.clone();}catch(e){reportHttp(method,url,res.status);return;}
    copy.json().then(function(data){
      var code=data&&typeof data.error_code==='string'?data.error_code:'';
      if(!Object.prototype.hasOwnProperty.call(EXPECTED_AUTH_CODES,code))reportHttp(method,url,res.status);
    },function(){reportHttp(method,url,res.status);});
  }
  function reportFail(res,method,url){
    var worker=/\.workers\.dev$/i.test(hostOf(url));
    var path=shortPath(url);
    if(worker){
      if(!isExpectedWorkerFail(path,res.status))reportHttp(method,url,res.status);
      return;
    }
    if(/^\/auth\/v1\//.test(path)&&res.status!==429){reportUnlessExpectedAuth(res,method,url);return;}
    reportHttp(method,url,res.status);
  }

  var nativeFetch=window.fetch;
  if(typeof nativeFetch==='function'){
    window.fetch=function(input,init){
      var p=nativeFetch.apply(this,arguments);
      var url='';
      try{url=typeof input==='string'?input:(input&&input.url)||'';}catch(e){}
      if(!API_HOSTS.test(hostOf(url)))return p;
      var method=String((init&&init.method)||(input&&input.method)||'GET').toUpperCase();
      // Returning the derived promise keeps the caller's own error handling
      // intact: a rejected fetch still rejects for them (and still reaches
      // Sentry as an unhandled rejection if they never catch it).
      return p.then(function(res){
        try{if(res&&!res.ok)reportFail(res,method,url);}catch(e){}
        return res;
      });
    };
  }

  // ── Public helpers ─────────────────────────────────────────────────────────
  window.FleetDesk=Object.assign(window.FleetDesk||{},{
    // Tag every later event with the tenant's UUID (never the company name).
    setTenant:function(id){
      if(!ready||!id)return;
      try{S.setTag('tenant',String(id));}catch(e){}
    },
    // App-detected failure that is not an exception, e.g. a PATCH that matched
    // no row. `extra` may hold flat strings / numbers only; it is scrubbed.
    reportError:function(message,extra){
      if(!ready)return;
      try{
        S.withScope(function(scope){
          scope.setLevel('error');
          var ex=scrubExtra(extra);
          if(ex.endpoint)scope.setTag('endpoint',String(ex.endpoint));
          if(ex.status!==undefined)scope.setTag('http_status',String(ex.status));
          scope.setExtras(ex);
          scope.setFingerprint(['app',String(message)]);
          S.captureMessage(String(message));
        });
      }catch(e){}
    },
    // CPK fuel fix B3: a note, not an error (level warning) — e.g. why a PDF
    // statement was read with the AI instead of from its own text. `message`
    // must be a fixed phrase; it is still scrubbed, and the tenant tag is
    // left off this event.
    reportNote:function(message){
      if(!ready)return;
      try{
        S.withScope(function(scope){
          scope.setLevel('warning');
          scope.setFingerprint(['note',String(message)]);
          scope.addEventProcessor(function(event){if(event.tags)delete event.tags.tenant;return event;});
          S.captureMessage(String(message));
        });
      }catch(e){}
    },
    // Console test hook. FleetDesk.testSentry() throws a genuine uncaught
    // error from a timer (an error thrown directly in the console never
    // reaches the global handler); FleetDesk.testSentry('rejection') fires an
    // unhandled promise rejection instead. Both must show up in Sentry.
    testSentry:function(kind){
      var nonce=Math.random().toString(36).slice(2,8);
      var label=kind==='rejection'?'rejection':'error';
      var msg='FleetDesk test '+label+' ('+PAGE+') '+nonce;
      setTimeout(function(){
        if(label==='rejection')Promise.reject(new Error(msg));
        else throw new Error(msg);
      },0);
      return (ready?'Sent: "'+msg+'"':'NOT sent — Sentry SDK is not loaded')+
        ' | environment='+ENV+' release='+FLEETDESK_RELEASE+' page='+PAGE;
    }
  });
})();
