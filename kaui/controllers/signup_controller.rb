# frozen_string_literal: true

require 'net/http'
require 'uri'
require 'json'
require 'cgi'

# "Create an account" for PRODUCT TEAMS, linked from Kaui's sign-in page (/signup). Public page.
# The account is made by Tana (gateway /dev/api/signup), which also makes the Kill Bill user with the same email
# and password, so the team can sign in to Kaui right away. It sees "My apps" until INSA approves its first app.
class SignupController < ApplicationController
  skip_before_action :authenticate_user!, :check_for_redirect_to_tenant_screen

  def new
    @form = {}
  end

  def create
    @form = params.permit(:name, :organization, :email, :password, :password_confirmation).to_h.symbolize_keys
    if @form[:password].to_s != @form[:password_confirmation].to_s
      @error = 'The two passwords are not the same.'
      return render(:new, status: :unprocessable_entity)
    end

    uri = URI.parse("#{ENV.fetch('GATEWAY_URL', 'http://host.docker.internal:8000').chomp('/')}/dev/api/signup")
    out = Net::HTTP::Post.new(uri)
    out['Content-Type'] = 'application/json'
    out['X-Forwarded-For'] = request.remote_ip
    out.body = { name: @form[:name], organization: @form[:organization], email: @form[:email], password: @form[:password] }.to_json
    res = Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == 'https', open_timeout: 5, read_timeout: 60) { |h| h.request(out) }
    # 409 = the email already has an account (made on the old /dev/ portal): with the right password, its Kaui
    # sign-in is set up now (the gateway's sign-in makes the Kill Bill user with that password).
    if res.code.to_i == 409
      out = Net::HTTP::Post.new(URI.parse(uri.to_s.sub(%r{/signup\z}, '/login')))
      out['Content-Type'] = 'application/json'
      out['X-Forwarded-For'] = request.remote_ip
      out.body = { email: @form[:email], password: @form[:password] }.to_json
      res = Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == 'https', open_timeout: 5, read_timeout: 60) { |h| h.request(out) }
      res = Struct.new(:code, :body).new('201', '') if res.code.to_i == 200
      @error = 'An account with this email already exists. Sign in instead (or type its password here to set up Kaui).' if res.code.to_i == 401
    end
    if res.code.to_i == 201
      redirect_to "/users/sign_in?username=#{CGI.escape(@form[:email].to_s.strip.downcase)}",
                  notice: 'Your account is ready. Sign in with your email and password, then create your app in My apps.'
    else
      @error ||= (JSON.parse(res.body.to_s)['error'] || {})['message'] rescue nil
      @error ||= 'Could not create the account. Please try again.'
      render :new, status: :unprocessable_entity
    end
  rescue StandardError => e
    Rails.logger.warn("Signup failed: #{e.class}: #{e.message}")
    @error = 'Tana is not reachable right now. Please try again in a minute.'
    render :new, status: :service_unavailable
  end
end
