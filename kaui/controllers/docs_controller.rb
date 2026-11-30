# frozen_string_literal: true

require 'net/http'
require 'uri'

# The developer docs, on the same site as Tana (both Kaui sites): /docs (guide), /docs/api, /docs/mcp. Public, no
# sign-in. The pages are docs/*.html from the repository (copied to ROOT/docs-static by kaui/Dockerfile); their CSS and
# JS are served as static files from /docs-static. The examples show the API's address (GATEWAY_PUBLIC_URL). Colours
# follow the site: green on the product teams' site, orange on the admin site.
#
# /docs/try/v1/... is the API reference's "Try it": it passes the request to the API (GATEWAY_URL) with the key the
# visitor typed. TEST keys only (birtu_test_...), so the docs can never change real data; no cookies or session are used.
class DocsController < ApplicationController
  skip_before_action :authenticate_user!, :check_for_redirect_to_tenant_screen
  skip_forgery_protection only: :try

  DIR = Rails.root.join('..', 'docs-static').to_s
  PAGES = { '' => 'index.html', 'api' => 'api.html', 'mcp' => 'mcp.html' }.freeze
  METHODS = { 'GET' => Net::HTTP::Get, 'POST' => Net::HTTP::Post, 'PUT' => Net::HTTP::Put }.freeze
  TEST_KEY = /\Abirtu_test_[A-Za-z0-9_.-]{8,200}\z/.freeze # keys are birtu_test_<prefix>.<secret>

  def show
    file = PAGES[params[:page].to_s] or return head(:not_found)
    path = File.join(DIR, file)
    return head(:not_found) unless File.file?(path)

    html = File.read(path)
               .gsub('{{API_BASE}}', ERB::Util.html_escape(api_base))
               .gsub('{{SITE}}', InsaMode.teams? ? 'teams' : 'admin')
               .gsub('{{TEAMS_URL}}', ERB::Util.html_escape(InsaMode.teams? ? '' : InsaMode.teams_url.to_s.chomp('/')))
               .gsub('{{V}}', version)
    response.headers['Cache-Control'] = 'no-cache'
    response.headers['X-Frame-Options'] = 'SAMEORIGIN'
    render html: html.html_safe, layout: false
  end

  def try
    klass = METHODS[request.method] or return error(405, 'method_not_allowed', 'Try it sends GET, POST or PUT')
    key = request.headers['X-API-Key'].to_s
    return error(400, 'test_key_only', 'Try it works with test keys only (birtu_test_...), so it never changes real data. Get one in My apps.') unless key.match?(TEST_KEY)

    rest = params[:path].to_s
    return error(404, 'not_found', 'Not an API path') unless rest.match?(%r{\A[A-Za-z0-9/_.:-]{1,300}\z}) && !rest.include?('..')

    uri = URI.parse("#{gateway_url}/v1/#{rest}")
    uri.query = request.query_string.presence
    out = klass.new(uri)
    out['X-API-Key'] = key
    out['Accept'] = 'application/json'
    out['User-Agent'] = 'birtu-docs-try-it'
    if klass != Net::HTTP::Get
      out['Content-Type'] = 'application/json'
      body = request.raw_post.to_s
      return error(413, 'body_too_large', 'The body is too large for Try it') if body.bytesize > 1_000_000
      out.body = body
    end
    res = Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == 'https', open_timeout: 5, read_timeout: 60) { |h| h.request(out) }
    %w[Content-Disposition Retry-After X-RateLimit-Limit X-RateLimit-Remaining X-RateLimit-Reset Idempotent-Replayed].each { |h| response.headers[h] = res[h] if res[h] }
    response.headers['Cache-Control'] = 'no-store'
    render body: res.body.to_s, status: res.code.to_i, content_type: res['Content-Type'] || 'application/json'
  rescue StandardError => e
    Rails.logger.warn("Docs try-it failed: #{e.class}: #{e.message}")
    error(502, 'not_reachable', 'The API did not answer. Try again in a moment.')
  end

  private

  def error(status, code, message)
    response.headers['Cache-Control'] = 'no-store'
    render json: { error: { code: code, message: message } }, status: status
  end

  def api_base
    ENV.fetch('GATEWAY_PUBLIC_URL', 'http://127.0.0.1:8000').chomp('/')
  end

  def gateway_url
    ENV.fetch('GATEWAY_URL', 'http://host.docker.internal:8000').chomp('/')
  end

  # Changes when the CSS or JS change, so browsers load the new ones.
  def version
    %w[docs.css docs.js api.js api-spec.js].map { |f| File.mtime(File.join(DIR, f)).to_i rescue 0 }.max.to_s
  end
end
