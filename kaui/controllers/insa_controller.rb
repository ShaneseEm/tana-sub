# frozen_string_literal: true

require 'net/http'
require 'uri'

# INSA (Tana) admin pages inside Kaui.
#
#   /insa?page=keys   Kaui page (Kaui header and INSA menu) showing the INSA screen in a frame
#   /insa/app         the INSA screens (HTML with Kaui's CSRF token); their script and styles are in /insa-static/
#   /insa/api/...     passes the call on to the Tana gateway (/admin/api/...), adding the Kaui username, the
#                     product (tenant) chosen in Kaui and the shared secret. Only signed-in Kaui users get here
#                     (ApplicationController), and POST/PUT/DELETE need Kaui's CSRF token.
class InsaController < ApplicationController
  PAGES = %w[overview products keys plans customers invoices integrators payments deliveries grace
             tasks jobs apilogs reports health audit staff].freeze
  METHODS = { 'GET' => Net::HTTP::Get, 'POST' => Net::HTTP::Post, 'PUT' => Net::HTTP::Put, 'DELETE' => Net::HTTP::Delete }.freeze
  STATIC = Rails.root.join('..', 'insa-static').to_s

  def show
    @page = PAGES.include?(params[:page]) ? params[:page] : 'overview'
  end

  def app
    html = File.read(File.join(STATIC, 'index.html')).gsub('/portal/', '/insa-static/')
    # Version stamps so browsers load the new script and styles after an update, not an old saved copy.
    %w[app.js app.css].each do |f|
      v = (File.mtime(File.join(STATIC, f)).to_i rescue 0)
      html = html.gsub("/insa-static/#{f}\"", "/insa-static/#{f}?v=#{v}\"")
    end
    html = html.sub('<head>', "<head>\n  <meta name=\"csrf-token\" content=\"#{form_authenticity_token}\">")
    render html: html.html_safe, layout: false
  end

  def proxy
    path = request.path.sub(%r{\A/insa/api/}, '')
    return head(:not_found) unless path.match?(%r{\A[A-Za-z0-9_\-/.]+\z}) && !path.include?('..')

    klass = METHODS[request.method]
    return head(:method_not_allowed) unless klass

    uri = URI.parse("#{gateway_url}/admin/api/#{path}")
    uri.query = request.query_string.presence
    out = klass.new(uri)
    out['X-Kaui-Secret'] = ENV.fetch('KAUI_GATEWAY_SECRET', 'dev-kaui-gateway-secret')
    out['X-Kaui-User'] = current_user.kb_username
    out['X-Kaui-Tenant'] = Kaui.current_tenant_user_options(current_user, session)[:api_key].to_s
    out['X-Forwarded-For'] = request.remote_ip
    if %w[POST PUT].include?(request.method)
      out['Content-Type'] = request.content_type.presence || 'application/json'
      out.body = request.raw_post
    end
    res = Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == 'https', open_timeout: 5, read_timeout: 120) { |h| h.request(out) }
    response.headers['Content-Disposition'] = res['Content-Disposition'] if res['Content-Disposition']
    response.headers['Cache-Control'] = 'no-store'
    render body: res.body.to_s, status: res.code.to_i, content_type: res['Content-Type'] || 'application/json'
  rescue StandardError => e
    Rails.logger.warn("INSA gateway call failed: #{e.class}: #{e.message}")
    render json: { error: { code: 'gateway_down', message: "The Tana gateway is not reachable (#{e.class.name})" } }, status: 502
  end

  private

  def gateway_url
    ENV.fetch('GATEWAY_URL', 'http://host.docker.internal:8000').chomp('/')
  end
end
