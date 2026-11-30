# frozen_string_literal: true

# See https://github.com/rails/rails/blob/c0a1dc256144b91aee5241fad2121e85e6d8093f/actionpack/test/dispatch/prefix_generation_test.rb#L278
KauiStandalone::Application.routes.default_url_options = { script_name: ActionController::Base.relative_url_root.to_s }

Rails.application.routes.draw do
  # The product's landing page (controllers/landing_controller.rb), teams' site only, before Kaui's root: "/" when signed out, and /welcome.
  if InsaMode.teams?
    signed_out = ->(req) { req.env['warden']&.user(:user).nil? }
    constraints(signed_out) { get '/' => 'landing#show', :as => 'team_landing' }
    # A signed-in team at "/" goes to its Overview (Kaui's root below would show Kaui's own home page).
    signed_in_team = ->(req) { u = req.env['warden']&.user(:user); u.present? && u.kb_username.to_s.include?('@') }
    constraints(signed_in_team) { get '/' => redirect('/team?page=overview'), :as => 'team_root_first' }
    get '/welcome' => 'landing#show', :as => 'landing'
  end
  root to: (ENV['KAUI_ROOT'].present? ? ENV['KAUI_ROOT'] : 'kaui/home#index')

  get '/health', to: 'health_check#health'

  # TWO DASHBOARDS IN ONE KAUI.
  # Product teams (Debo, Erga, ...) sign in with their email, so their Kaui username contains "@" (staff usernames
  # never do). A team starts on "My product" (controllers/team_controller.rb), works with its own product only, and
  # Kaui's tenant, user, admin and plugin pages, the INSA pages and "create account" send it back to its start page.
  # Kill Bill also refuses it anything outside its role. Staff never see the team pages.
  product_team = lambda do |req|
    user = req.env['warden']&.user(:user)
    user.present? && user.kb_username.to_s.include?('@')
  end
  insa_staff = lambda do |req|
    user = req.env['warden']&.user(:user)
    user.present? && !user.kb_username.to_s.include?('@')
  end
  # Product teams create their account here (linked from the sign-in page). Public. Only on the teams' site
  # (KAUI_MODE=teams, config/initializers/insa_mode.rb); the admin site sends people there.
  if InsaMode.teams?
    get '/signup' => 'signup#new', :as => 'team_signup'
    post '/signup' => 'signup#create'
  else
    get '/signup' => redirect("#{InsaMode.teams_url}/signup"), :as => 'team_signup'
  end
  # Developer docs (controllers/docs_controller.rb), public, on both sites: /docs, /docs/api, /docs/mcp.
  get '/docs' => 'docs#show', :as => 'docs'
  get '/docs/:page' => 'docs#show', :constraints => { :page => /api|mcp/ }, :as => 'docs_page'
  # "Try it" on the API reference: passes the request to the API with a TEST key (controllers/docs_controller.rb).
  match '/docs/try/v1/*path' => 'docs#try', :via => [:get, :post, :put], :format => false, :as => 'docs_try'
  constraints(product_team) do
    # A team without an active product yet: Kaui would send it to "create a tenant"; it goes to My apps instead.
    match '/admin_tenants/new' => redirect('/team/apps'), :via => :all, :as => 'team_block_new_tenant'
    # Buyers come from the product's website (through /v1), never typed into Kaui.
    match '/accounts/new' => redirect('/team?page=subscribers'), :via => :all, :as => 'team_block_new_account'
    post '/accounts' => redirect('/team?page=subscribers'), :as => 'team_block_create_account'
    # After Kaui picked the product: the page the team clicked (controllers/team_controller.rb), else Overview.
    team_start = redirect do |_params, req|
      page = req.session.delete(:team_after_tenant).to_s
      "/team?page=#{TeamController::PAGES.include?(page) ? page : 'overview'}"
    end
    get '/' => team_start, :as => 'team_root'
    get '/home' => team_start, :as => 'team_home'
    %w[admin_tenants admin_allowed_users admin kpm insa].each do |page|
      match "/#{page}" => redirect('/team?page=overview'), :via => :all, :as => "team_block_#{page}"
      match "/#{page}/*rest" => redirect('/team?page=overview'), :via => :all, :format => false, :as => "team_block_#{page}_rest"
    end
  end
  constraints(insa_staff) do
    match '/team' => redirect('/'), :via => :all, :as => 'staff_block_team'
    match '/team/*rest' => redirect('/'), :via => :all, :format => false, :as => 'staff_block_team_rest'
  end

  # Product team pages ("My product" menu): read only, GET only.
  get '/team' => 'team#show', :as => 'team'
  get '/team/app' => 'team#app'
  match '/team/api/*path' => 'team#proxy', :via => [:get, :post], :format => false
  # Product team "My apps" (API key requests) and "Developer tools" (with the team's API key).
  get '/team/apps' => 'team#apps', :as => 'team_apps'
  get '/team/switch-data' => 'team#switch_data', :as => 'team_switch_data'
  get '/team/portal' => 'team#portal'
  match '/team/dev/*path' => 'team#dev_proxy', :via => [:get, :post], :format => false
  match '/team/v1/*path' => 'team#v1_proxy', :via => [:get, :post, :put, :delete], :format => false

  # INSA: the Birtu Bill admin pages inside Kaui (controllers/insa_controller.rb). Before the Kaui mount so they win.
  get '/insa' => 'insa#show', :as => 'insa'
  get '/insa/app' => 'insa#app'
  match '/insa/api/*path' => 'insa#proxy', :via => [:get, :post, :put, :delete], :format => false
  # A product (tenant) is created in INSA > Products, which makes its key and secret. Kaui's own
  # "Add New Tenant" form (asks to type them) opens that page instead.
  get '/admin_tenants/new' => redirect('/insa?page=products')

  # We mount KAUI as root, since this is the primary engine
  mount Kaui::Engine => '/', :as => 'kaui_engine'

  mount Kanaui::Engine => '/analytics', :as => 'kanaui_engine'
  mount Avatax::Engine => '/avatax', :as => 'avatax_engine'
  mount KPM::Engine => '/kpm', :as => 'kpm_engine'
  mount PaymentTest::Engine => '/payment_test', :as => 'payment_test_engine'
  mount Kenui::Engine => '/kenui', :as => 'kenui_engine'
  mount Deposit::Engine => '/deposit', :as => 'deposit_engine'
  mount Aviate::Engine => '/aviate', :as => 'aviate_engine'

  scope '/main' do
    match '/available_engines' => 'main#available_engines', :via => :get, :as => 'available_engines'
  end
end
