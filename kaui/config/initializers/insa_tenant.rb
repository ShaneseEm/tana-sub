# frozen_string_literal: true

# INSA: choosing which product data to open (Kaui calls it a "tenant").
#
# Kaui's own rule: no tenant chosen in this sign-in -> "Select a tenant" (red) and its tenant page. That message is
# confusing for product teams and nobody told them where to choose. Instead:
#   - a product team is put straight into its product's LIVE data (its TEST copy is one click away:
#     My product > Switch to test data); a team without any product yet goes to My apps with a short explanation;
#   - INSA staff get a plain "Choose a product" message on the choice page.
module InsaTenant
  # The team's live data (the product, not its TEST copy) among the tenants it may open.
  def self.live_of(tenants)
    tenants.find { |t| t.name.to_s !~ /\sTEST\b/ } || tenants.first
  end

  # The other half of the pair: live <-> TEST copy of the same product (names "debo (debosaas)" / "debo TEST (debosaas-test)").
  def self.twin_of(tenants, current_id)
    cur = tenants.find { |t| t.kb_tenant_id == current_id }
    return nil unless cur

    base = cur.name.to_s.sub(/\s*\([^)]*\)\z/, '').sub(/\s+TEST\z/, '')
    want_test = cur.name.to_s !~ /\sTEST\b/
    tenants.find { |t| t.kb_tenant_id != current_id && t.name.to_s.sub(/\s*\([^)]*\)\z/, '').sub(/\s+TEST\z/, '') == base && (t.name.to_s =~ /\sTEST\b/ ? true : false) == want_test }
  end

  def self.tenants_for(user)
    Kaui::AllowedUser.find_by_kb_username(user.kb_username)&.kaui_tenants.to_a
  rescue StandardError
    []
  end
end

Rails.application.config.to_prepare do
  # Kaui sends everyone to its tenant page after signing in. A product team goes straight into its live data instead;
  # the page is shown only when the team asks for it (?choose=1: a team with several products).
  Kaui::TenantsController.class_eval do
    before_action :insa_team_straight_in, :only => :index

    def insa_team_straight_in
      return unless current_user&.kb_username.to_s.include?('@')
      return if params[:choose].present?

      tenants = InsaTenant.tenants_for(current_user)
      return if tenants.empty?

      pick = tenants.find { |t| t.kb_tenant_id == session[:kb_tenant_id] } || InsaTenant.live_of(tenants)
      session[:kb_tenant_id] = pick.kb_tenant_id
      session[:kb_tenant_name] = pick.name
      session[:tenant_id] = pick.id
      redirect_to stored_location_for(:user) || '/team?page=overview'
    end
  end

  ApplicationController.class_eval do
    def check_for_redirect_to_tenant_screen
      return if Kaui.user_assigned_valid_tenant?(current_user, session)

      team = current_user.present? && current_user.kb_username.to_s.include?('@')
      tenants = InsaTenant.tenants_for(current_user)

      if team && tenants.any?
        live = InsaTenant.live_of(tenants)
        session[:kb_tenant_id] = live.kb_tenant_id
        session[:kb_tenant_name] = live.name
        session[:tenant_id] = live.id
        return
      end

      if params[:format] == 'json' || request.format.json?
        render json: { error: 'No product chosen yet' }
        return
      end

      session[:kb_tenant_id] = nil
      if team
        flash[:notice] = 'Your team has no product yet. Create an app below; when INSA approves it, your product\'s pages open here.'
        redirect_to '/team/apps'
      else
        flash[:notice] = 'Choose a product first: INSA staff work in one product at a time.'
        redirect_to Kaui.tenant_home_path.call
      end
    end
  end
end
