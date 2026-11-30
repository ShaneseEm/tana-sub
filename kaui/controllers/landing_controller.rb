# frozen_string_literal: true

# The product's landing page (team/landing.html, copied to ROOT/team-static by kaui/Dockerfile). Public. On the teams'
# site it is "/" for visitors who are not signed in (signed-in teams go straight to their Overview), and /welcome for
# everyone; it shows Sign in / Create account, or "Open my workspace" when signed in.
class LandingController < ApplicationController
  skip_before_action :authenticate_user!, :check_for_redirect_to_tenant_screen

  FILE = Rails.root.join('..', 'team-static', 'landing.html').to_s

  def show
    return head(:not_found) unless File.file?(FILE)

    html = File.read(FILE)
               .gsub('{{SIGNED_IN}}', user_signed_in? ? 'true' : 'false')
               .gsub('{{ADMIN_URL}}', ERB::Util.html_escape(InsaMode.admin_url.to_s.chomp('/')))
    response.headers['Cache-Control'] = 'no-cache'
    response.headers['X-Frame-Options'] = 'SAMEORIGIN'
    render html: html.html_safe, layout: false
  end
end
