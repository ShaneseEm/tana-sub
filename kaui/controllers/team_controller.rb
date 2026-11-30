# frozen_string_literal: true

require 'net/http'
require 'uri'

# Pages for a PRODUCT TEAM inside Kaui (its own product only).
#
#   /team?page=overview   "My product" pages (overview, subscribers, invoices, payments, plans): read only
#   /team/app             their screens (HTML); script and styles in /team-static/
#   /team/api/...         GET/POST -> gateway /team/api/... (needs an active key for the product chosen in Kaui;
#                         POST only adds/ticks the team's own tasks and retries its own webhooks)
#
#   /team/apps            "My apps" and "Developer tools" (works before the team has any product)
#   /team/portal          their screens (HTML, with Kaui's CSRF token); script and styles in /team-static/portal/
#   /team/dev/...         -> gateway /dev/api/... : the team's apps and key requests (who = the Kaui sign-in)
#   /team/v1/...          -> gateway /v1/...      : developer tools, with the API key the team pasted (X-API-Key)
#
# Each call to the gateway carries the shared secret and the Kaui username (the team's email). Staff (usernames
# without "@") are sent away from all of these by config/routes.rb. POST/PUT/DELETE need Kaui's CSRF token.
class TeamController < ApplicationController
  PAGES = %w[overview subscribers invoices payments plans tasks jobs reports apilogs].freeze
  STATIC = Rails.root.join('..', 'team-static').to_s
  METHODS = { 'GET' => Net::HTTP::Get, 'POST' => Net::HTTP::Post, 'PUT' => Net::HTTP::Put, 'DELETE' => Net::HTTP::Delete }.freeze
  # The account calls a team may make through Kaui (sign-up, sign-in and sign-out are Kaui's own).
  DEV_PATHS = %r{\A(me|status|contacts|contacts/\d{1,18}/(update|remove|resend|test)|kaui|products|key-requests|apps|key-requests/[0-9a-f-]{36}/(reveal|roll|test-key)|mcp-keys|mcp-keys/\d{1,18}/revoke)\z}.freeze

  # "My apps" works before INSA approved anything, so no product (tenant) is needed for these.
  skip_before_action :check_for_redirect_to_tenant_screen, :only => %i[apps portal dev_proxy v1_proxy switch_data]
  # No product chosen yet in this sign-in: Kaui picks it first and then goes "home". Remember the page clicked, so
  # "home" (config/routes.rb) opens it instead of Overview.
  prepend_before_action :remember_page, :only => :show

  def show
    @page = PAGES.include?(params[:page]) ? params[:page] : 'overview'
  end

  def app
    html = File.read(File.join(STATIC, 'index.html'))
              .gsub('/team-static/team.css', "/team-static/team.css?v=#{version('team.css')}")
              .gsub('/team-static/team.js', "/team-static/team.js?v=#{version('team.js')}")
    html = html.sub('<head>', "<head>\n  <meta name=\"csrf-token\" content=\"#{form_authenticity_token}\">")
    render html: html.html_safe, layout: false
  end

  def apps; end

  # One click between the product's LIVE data and its TEST copy (like a "test mode" switch), back to the same page.
  # Several products: the choice page (?choose=1).
  def switch_data
    tenants = InsaTenant.tenants_for(current_user)
    twin = InsaTenant.twin_of(tenants, session[:kb_tenant_id])
    return redirect_to('/tenants?choose=1') unless twin

    session[:kb_tenant_id] = twin.kb_tenant_id
    session[:kb_tenant_name] = twin.name
    session[:tenant_id] = twin.id
    page = PAGES.include?(params[:page].to_s) ? params[:page] : 'overview'
    redirect_to "/team?page=#{page}"
  end

  def portal
    html = File.read(File.join(STATIC, 'portal', 'index.html'))
              .gsub('/dev/dev.css', "/team-static/portal/dev.css?v=#{version('portal/dev.css')}")
              .gsub('/dev/dev.js', "/team-static/portal/dev.js?v=#{version('portal/dev.js')}")
    # The API's public address (where the MCP server answers): the AI assistants page fills it into the set-ups.
    html = html.sub('<head>', "<head>\n  <meta name=\"csrf-token\" content=\"#{form_authenticity_token}\">\n  <meta name=\"tana-api\" content=\"#{ERB::Util.html_escape(gateway_public_url)}\">")
    render html: html.html_safe, layout: false
  end

  def proxy
    path = safe_path('/team/api/') or return head(:not_found)
    return head(:method_not_allowed) unless %w[GET POST].include?(request.method)

    forward(request.method, "/team/api/#{path}", tenant: true)
  end

  def dev_proxy
    path = request.path.sub(%r{\A/team/dev/}, '')
    return head(:not_found) unless path.match?(DEV_PATHS) && %w[GET POST].include?(request.method)

    forward(request.method, "/dev/api/#{path}")
  end

  def v1_proxy
    path = safe_path('/team/v1/') or return head(:not_found)
    return head(:method_not_allowed) unless METHODS.key?(request.method)

    forward(request.method, "/v1/#{path}", api_key: true)
  end

  private

  def remember_page
    session[:team_after_tenant] = params[:page] if PAGES.include?(params[:page]) && session[:kb_tenant_id].blank?
  end

  # A version stamp on the script and style links (the file's change time), so a browser loads the new file after an
  # update instead of an old saved copy.
  def version(file)
    File.mtime(File.join(STATIC, file)).to_i
  rescue StandardError
    0
  end

  def safe_path(prefix)
    path = request.path.sub(/\A#{Regexp.escape(prefix)}/, '')
    path.match?(%r{\A[A-Za-z0-9_\-/.]+\z}) && !path.include?('..') ? path : nil
  end

  def forward(method, path, tenant: false, api_key: false)
    uri = URI.parse("#{gateway_url}#{path}")
    uri.query = request.query_string.presence
    out = METHODS[method].new(uri)
    out['X-Kaui-Secret'] = ENV.fetch('KAUI_GATEWAY_SECRET', 'dev-kaui-gateway-secret')
    out['X-Kaui-User'] = current_user.kb_username
    out['X-Kaui-Tenant'] = Kaui.current_tenant_user_options(current_user, session)[:api_key].to_s if tenant
    out['X-API-Key'] = request.headers['X-API-Key'].to_s if api_key
    out['Idempotency-Key'] = request.headers['Idempotency-Key'] if api_key && request.headers['Idempotency-Key'].present?
    out['X-Forwarded-For'] = request.remote_ip
    if %w[POST PUT].include?(method)
      out['Content-Type'] = request.content_type.presence || 'application/json'
      out.body = request.raw_post
    end
    res = Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == 'https', open_timeout: 5, read_timeout: 120) { |h| h.request(out) }
    response.headers['Content-Disposition'] = res['Content-Disposition'] if res['Content-Disposition']
    response.headers['Cache-Control'] = 'no-store'
    render body: res.body.to_s, status: res.code.to_i, content_type: res['Content-Type'] || 'application/json'
  rescue StandardError => e
    Rails.logger.warn("Team gateway call failed: #{e.class}: #{e.message}")
    render json: { error: { code: 'gateway_down', message: "Tana is not reachable (#{e.class.name})" } }, status: 502
  end

  def gateway_url
    ENV.fetch('GATEWAY_URL', 'http://host.docker.internal:8000').chomp('/')
  end

  def gateway_public_url
    ENV.fetch('GATEWAY_PUBLIC_URL', 'http://127.0.0.1:8000').chomp('/')
  end
end
