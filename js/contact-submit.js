document.addEventListener('DOMContentLoaded', () => {
  if (!window.location.pathname.endsWith('/contact.html')) return;

  const originalForm = document.getElementById('contactForm');
  const successBox = document.getElementById('formSuccess');
  if (!originalForm || !successBox) return;

  const form = originalForm.cloneNode(true);
  originalForm.replaceWith(form);

  // 防推销：一个真人看不到的隐藏栏（机器常会顺手填上）+ 记下页面打开时间。
  // 只用来让后台给疑似推销加标记，不拦截任何提交。
  const formOpenedAt = Date.now();
  const honeypotWrap = document.createElement('div');
  honeypotWrap.setAttribute('aria-hidden', 'true');
  honeypotWrap.style.cssText = 'position:absolute;left:-10000px;top:auto;width:1px;height:1px;overflow:hidden;';
  const honeypotInput = document.createElement('input');
  honeypotInput.name = 'website';
  honeypotInput.tabIndex = -1;
  honeypotInput.autocomplete = 'off';
  honeypotWrap.appendChild(honeypotInput);
  form.appendChild(honeypotWrap);

  // Set RENTALINCA_TURNSTILE_SITE_KEY in a small deployment config script to
  // enable the widget. The backend remains compatible with local development
  // when TURNSTILE_SECRET_KEY is not configured.
  const turnstileEnabled = Boolean(window.RENTALINCA_TURNSTILE_SITE_KEY);
  let widget = null;
  let pendingSubmit = false;
  let turnstileErrored = false;

  // GA4 failure event. Only the form name and a short error type, never
  // anything the visitor typed.
  const trackError = (errorType) => {
    try {
      if (typeof window.gtag === 'function') {
        window.gtag('event', 'form_submit_error', { form_name: 'contact', error_type: errorType });
      }
    } catch {}
  };

  if (turnstileEnabled) {
    widget = document.createElement('div');
    widget.className = 'cf-turnstile';
    widget.style.cssText = 'margin:4px 0 16px;min-height:65px;';
    widget.dataset.sitekey = window.RENTALINCA_TURNSTILE_SITE_KEY;
    widget.dataset.callback = 'rentalincaTurnstileDone';
    widget.dataset.errorCallback = 'rentalincaTurnstileError';
    widget.dataset.expiredCallback = 'rentalincaTurnstileExpired';
    // Put the check above the submit button so people see it before clicking.
    const submitForWidget = form.querySelector('button[type="submit"]');
    if (submitForWidget) submitForWidget.parentNode.insertBefore(widget, submitForWidget);
    else form.appendChild(widget);
    window.rentalincaTurnstileDone = () => {
      turnstileErrored = false;
      if (errorBox) errorBox.style.display = 'none';
      if (pendingSubmit) {
        pendingSubmit = false;
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else form.querySelector('button[type="submit"]')?.click();
      }
    };
    window.rentalincaTurnstileError = () => { turnstileErrored = true; };
    window.rentalincaTurnstileExpired = () => { try { window.turnstile && window.turnstile.reset(); } catch {} };
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
    script.async = true;
    document.head.appendChild(script);
  }

  let errorBox = form.querySelector('.form-error-message');
  if (!errorBox) {
    errorBox = document.createElement('p');
    errorBox.className = 'form-error-message';
    errorBox.style.cssText = 'display:none;margin:0 0 14px;padding:12px 14px;border:1.5px solid #f3b8b2;border-radius:10px;background:#fef3f2;color:#b42318;font-size:.9rem;line-height:1.6;';
    errorBox.setAttribute('role', 'alert');
  }
  // Errors show right above the submit button, where people are looking.
  const submitForError = form.querySelector('button[type="submit"]');
  if (submitForError) submitForError.parentNode.insertBefore(errorBox, widget || submitForError);
  else form.appendChild(errorBox);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();

    const submitButton = form.querySelector('button[type="submit"]');
    if (submitButton?.disabled) return;
    const originalLabel = submitButton?.dataset.originalLabel || submitButton?.textContent || 'Submit';
    if (submitButton) {
      submitButton.dataset.originalLabel = originalLabel;
      submitButton.textContent = 'Submitting...';
      submitButton.disabled = true;
    }
    errorBox.style.display = 'none';

    const textInput = form.querySelector('input[type="text"]');
    const phoneInput = form.querySelector('input[type="tel"]');
    const emailInput = form.querySelector('input[type="email"]');
    const selects = form.querySelectorAll('select');
    const notesInput = form.querySelector('textarea');
    const estimateSummary = (() => {
      try { return JSON.parse(sessionStorage.getItem('rentalincaEstimate') || 'null'); } catch { return null; }
    })();
    const tenantSearch = (() => {
      try { return JSON.parse(sessionStorage.getItem('rentalincaTenantSearch') || 'null'); } catch { return null; }
    })();
    // Turnstile writes its token to cf-turnstile-response, not to our own hidden
    // turnstileToken field. Reading only turnstileToken sent an empty token and
    // the API rejected every inquiry ("Turnstile verification is required").
    const readTurnstileToken = () =>
      form.querySelector('input[name="cf-turnstile-response"]')?.value ||
      (window.turnstile && typeof window.turnstile.getResponse === 'function' ? window.turnstile.getResponse() : '') ||
      form.querySelector('input[name="turnstileToken"]')?.value ||
      '';
    const turnstileToken = readTurnstileToken();
    // Not verified yet: tell them right away instead of waiting. If the check
    // finishes afterwards, the callback above sends the form automatically.
    if (!turnstileToken && turnstileEnabled) {
      if (submitButton) {
        submitButton.disabled = false;
        submitButton.textContent = originalLabel;
      }
      const widgetMissing = turnstileErrored || !window.turnstile;
      errorBox.textContent = widgetMissing
        ? '人机验证没有加载出来，暂时提交不了。请刷新页面再试，或直接微信 / 电话 (949) 656-1278 联系 David。'
        : '还差一步：请先完成提交按钮上方的人机验证（勾选「我是真人」），完成后会自动提交。';
      errorBox.style.display = 'block';
      pendingSubmit = !widgetMissing;
      trackError(widgetMissing ? 'turnstile_unavailable' : 'turnstile_not_done');
      try { (widget || errorBox).scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
      return;
    }
    pendingSubmit = false;
    const query = new URLSearchParams(window.location.search);

    const payload = {
      source: 'contact-form',
      page: window.location.pathname,
      name: textInput?.value.trim() || '',
      phone: phoneInput?.value.trim() || '',
      email: emailInput?.value.trim() || '',
      serviceNeeded: selects[0]?.value.trim() || (tenantSearch ? '找租房 Find a Rental' : ''),
      city: selects[1]?.value.trim() || tenantSearch?.city || '',
      appointmentSlot: selects[2]?.value.trim() || '',
      notes: [notesInput?.value.trim() || '', tenantSearch ? '找房助手：预算 $' + tenantSearch.budget + '，房型 ' + tenantSearch.type + '，入住 ' + (tenantSearch.moveIn || '不限') : ''].filter(Boolean).join('\n'),
      source: query.get('source') || (estimateSummary ? estimateSummary.source : 'contact-form'),
      estimateId: estimateSummary?.estimateId || query.get('estimateId') || '',
      estimatedRent: estimateSummary?.displayRange || query.get('estimatedRent') || ''
      ,turnstileToken
      ,website: honeypotInput.value || ''
      ,formElapsedMs: Date.now() - formOpenedAt
    };

    let errorType = 'network';
    try {
      const response = await fetch('/api/inquiries', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });

      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.ok) {
        errorType = response.ok ? 'bad_response' : 'http_' + response.status;
        throw new Error(result.error || 'Unable to submit inquiry right now.');
      }

      form.style.display = 'none';
      successBox.style.display = 'block';
      const id = successBox.querySelector('.form-confirmation-id');
      if (id) id.textContent = '咨询编号：' + (result.id || '已生成');
      // The form above it collapses, so bring the confirmation into view.
      try { successBox.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
      try { successBox.focus({ preventScroll: true }); } catch {}
      try { sessionStorage.removeItem('rentalincaEstimate'); } catch {}
      try { sessionStorage.removeItem('rentalincaTenantSearch'); } catch {}
      if (window.ricaTrack) {
        window.ricaTrack('lead_submitted', { source: payload.source, page: payload.page });
      }
      // GA4：只在服务端返回成功（response.ok 且 result.ok）之后才发
      try { if (typeof window.gtag === 'function') window.gtag('event', 'generate_lead', { source: payload.source, page: payload.page }); } catch {}
    } catch (error) {
      if (submitButton) {
        submitButton.disabled = false;
        submitButton.textContent = originalLabel;
      }
      // Turnstile tokens are single-use; get a fresh one before the next try.
      try { window.turnstile && window.turnstile.reset(); } catch {}
      errorBox.textContent = '提交没有成功，请稍后再试，或直接微信 / 电话联系 David。';
      errorBox.style.display = 'block';
      if (window.ricaTrack) {
        window.ricaTrack('lead_failed', { source: payload.source });
      }
      trackError(errorType);
    }
  });
});
