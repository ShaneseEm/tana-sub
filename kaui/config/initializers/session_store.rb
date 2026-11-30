# frozen_string_literal: true

# INSA: the admin Kaui and the product teams' Kaui run from the same image. Each keeps its sign-in in its own cookie,
# so a person can be signed in to both at once and one never replaces the other (even on the same host).
KauiStandalone::Application.config.session_store :cookie_store,
                                                 key: ENV.fetch('KAUI_SESSION_KEY') { ENV['KAUI_MODE'] == 'teams' ? '_birtu_teams_session' : '_birtu_admin_session' }
