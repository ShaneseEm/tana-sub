# frozen_string_literal: true

# INSA: two Kauis from one image, like most systems keep a staff site apart from the customer site.
#
#   KAUI_MODE=admin  (default)  INSA staff only    (Kaui usernames without "@")
#   KAUI_MODE=teams             product teams only (they sign in with their email, so "@")
#
# Checked every time Kaui knows who is signed in (at sign-in and on every page). The wrong kind of user is signed out
# at once and the sign-in page says where to go instead.
module InsaMode
  def self.teams?
    ENV['KAUI_MODE'] == 'teams'
  end

  def self.admin_url
    ENV.fetch('KAUI_ADMIN_URL', 'http://127.0.0.1:9090').chomp('/')
  end

  def self.teams_url
    ENV.fetch('KAUI_TEAMS_URL', 'http://127.0.0.1:9091').chomp('/')
  end
end

Warden::Manager.after_set_user do |user, auth, opts|
  next unless opts[:scope] == :user && user.respond_to?(:kb_username)

  team = user.kb_username.to_s.include?('@')
  next if team == InsaMode.teams?

  auth.logout(:user)
  message = if team
              "This is the INSA admin site. Product teams sign in at #{InsaMode.teams_url}"
            else
              "This is the product teams' site. INSA staff sign in at #{InsaMode.admin_url}"
            end
  throw :warden, scope: :user, message: message
end
