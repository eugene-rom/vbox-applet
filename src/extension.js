/* global global */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

const TEXT_VBOXAPP = 'VirtualBox applet';
const TEXT_LOGID   = 'vbox-applet';
const DEBUG        = false;

const SETTING_SORT               = 'sort';
const SETTING_SHOW_SEARCH        = 'show-search';
const SETTING_SHOW_RUNNING_COUNT = 'show-running-count';

const VM_LINE_REGEX     = /^"(.+)" \{([0-9a-f-]+)\}$/i;
const INACCESSIBLE_NAME = '<inaccessible>';

class ScrollableMenuSection extends PopupMenu.PopupMenuSection
{
    constructor()
    {
        super();

        this.scrollView = new St.ScrollView( {
            overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            enable_mouse_scrolling: true,
            x_expand: true
        } );

        if ( typeof this.scrollView.set_child === 'function' ) {
            this.scrollView.set_child( this.box );
        }
        else {
            this.scrollView.add_actor( this.box );
        }

        this.actor = this.scrollView;
        this.actor._delegate = this;
    }

    resetScroll() {
        let adjustment = this.scrollView.vadjustment
            ?? this.scrollView.vscroll?.adjustment;
        if ( adjustment ) {
            adjustment.value = 0;
        }
    }
}

class VBoxAppletBtn extends PanelMenu.Button
{
    static {
        GObject.registerClass(this);
    }

    constructor( path, settings )
    {
        super( 0.0, TEXT_VBOXAPP );

        this._settings = settings;
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._populateCancellable = null;
        this._markRunningCancellable = null;
        this._focusIdleId = null;
        this._runningCheckIds = new Set();
        this._pendingWindows = new Map();
        this._windowCreatedId = null;
        this._windowDestroyedId = null;
        this._populated = false;
        this._menuitems = [];
        this._noMatchItem = null;

        let panelBox = new St.BoxLayout( {
            style_class: 'panel-status-indicators-box vbox-applet-box'
        } );
        let gicon = Gio.icon_new_for_string( path + '/icons/vbox-symbolic.svg' );
        let icon = new St.Icon( {
            gicon: gicon,
            style_class: 'system-status-icon',
            y_align: Clutter.ActorAlign.CENTER
        } );
        this._countLabel = new St.Label( {
            text: '',
            style_class: 'vbox-applet-count',
            y_align: Clutter.ActorAlign.START,
            visible: false
        } );
        panelBox.add_child( icon );
        panelBox.add_child( this._countLabel );
        this.add_child( panelBox );

        this._buildMenuLayout();

        this.menu.connect( 'open-state-changed', ( _menu, isOpen ) => this._onOpenStateChanged( isOpen ) );
        this._syncRunningCountTracking();
        this.connect( 'destroy', this._cleanup.bind(this) );

        this._populateMenu();
    }

    _buildMenuLayout()
    {
        this._searchClearIcon = new St.Icon( {
            icon_name: 'edit-clear-symbolic',
            style_class: 'popup-menu-icon',
            visible: false
        } );

        this._searchEntry = new St.Entry( {
            style_class: 'search-entry',
            hint_text: _( 'Search...' ),
            track_hover: true,
            can_focus: true,
            x_expand: true,
            primary_icon: new St.Icon( {
                icon_name: 'edit-find-symbolic',
                style_class: 'popup-menu-icon'
            } ),
            secondary_icon: this._searchClearIcon
        } );

        this._searchEntry.clutter_text.connect( 'text-changed', () => this._onSearchChanged() );
        this._searchEntry.clutter_text.connect( 'key-press-event', ( _actor, event ) => this._onSearchKeyPress( event ) );
        this._searchEntry.connect( 'secondary-icon-clicked', () => {
            this._searchEntry.set_text( '' );
            this._searchEntry.grab_key_focus();
        } );

        this._searchItem = new PopupMenu.PopupBaseMenuItem( {
            reactive: false,
            can_focus: false
        } );
        this._searchItem.remove_style_class_name( 'popup-inactive-menu-item' );
        this._searchItem.add_child( this._searchEntry );
        this._searchItem.visible = false;
        this.menu.addMenuItem( this._searchItem );

        this._vmSection = new ScrollableMenuSection();
        this._vmSection.addMenuItem( new PopupMenu.PopupMenuItem( _( 'Loading...' ), { reactive: false, can_focus: false } ) );
        this.menu.addMenuItem( this._vmSection );

        this.menu.addMenuItem( new PopupMenu.PopupSeparatorMenuItem() );

        let menuitemRefresh = new PopupMenu.PopupMenuItem( _( 'Refresh' ) );
        menuitemRefresh.connect( 'activate', () => this._populateMenu() );
        this.menu.addMenuItem( menuitemRefresh );

        let optionsSubMenu = new PopupMenu.PopupSubMenuMenuItem( _( 'Options' ) );

        let sort = this._settings.get_boolean( SETTING_SORT );
        this._sortItem = new PopupMenu.PopupSwitchMenuItem( _( 'Sort' ), sort );
        this._sortItem.connect( 'toggled', ( _item, state ) => this._toggleSort( state ) );
        optionsSubMenu.menu.addMenuItem( this._sortItem );

        let showSearch = this._settings.get_boolean( SETTING_SHOW_SEARCH );
        this._searchToggleItem = new PopupMenu.PopupSwitchMenuItem( _( 'Search' ), showSearch );
        this._searchToggleItem.connect( 'toggled', ( _item, state ) => this._toggleSearch( state ) );
        optionsSubMenu.menu.addMenuItem( this._searchToggleItem );

        let showRunningCount = this._settings.get_boolean( SETTING_SHOW_RUNNING_COUNT );
        this._runningCountToggleItem = new PopupMenu.PopupSwitchMenuItem( _( 'Running count' ), showRunningCount );
        this._runningCountToggleItem.connect( 'toggled', ( _item, state ) => this._toggleRunningCount( state ) );
        optionsSubMenu.menu.addMenuItem( this._runningCountToggleItem );

        this.menu.addMenuItem( optionsSubMenu );

        let menuitemStartVBox = new PopupMenu.PopupMenuItem( _( 'VirtualBox...' ) );
        menuitemStartVBox.connect( 'activate', () => this._startVbox() );
        this.menu.addMenuItem( menuitemStartVBox );
    }

    _cleanup()
    {
        this._destroyed = true;

        this._disconnectWindowTracking();

        if ( this._focusIdleId ) {
            GLib.Source.remove( this._focusIdleId );
            this._focusIdleId = null;
        }

        this._cancellable?.cancel();
        this._cancellable = null;

        this._populateCancellable?.cancel();
        this._populateCancellable = null;

        this._markRunningCancellable?.cancel();
        this._markRunningCancellable = null;

        this._menuitems = [];
        this._noMatchItem = null;
        this._countLabel = null;
        this._settings = null;
    }

    _disconnectWindowTracking()
    {
        if ( this._windowCreatedId ) {
            global.display.disconnect( this._windowCreatedId );
            this._windowCreatedId = null;
        }

        if ( this._windowDestroyedId ) {
            global.window_manager.disconnect( this._windowDestroyedId );
            this._windowDestroyedId = null;
        }

        for ( let [mw, ids] of this._pendingWindows ) {
            mw.disconnect( ids.wmClassId );
            mw.disconnect( ids.unmanagedId );
        }
        this._pendingWindows.clear();

        this._clearRunningChecks();
    }

    _syncRunningCountTracking()
    {
        if ( this._destroyed ) {
            return;
        }

        let enabled = this._settings.get_boolean( SETTING_SHOW_RUNNING_COUNT );
        if ( enabled ) {
            if ( !this._windowCreatedId ) {
                this._windowCreatedId = global.display.connect( 'window-created', ( _display, mw ) => this._onWindowCreated( mw ) );
            }
            if ( !this._windowDestroyedId ) {
                this._windowDestroyedId = global.window_manager.connect( 'destroy', ( _wm, actor ) => this._onWindowDestroyed( actor?.metaWindow ) );
            }
        }
        else {
            this._disconnectWindowTracking();
            this._updateRunningCount( 0 );
        }
    }

    _updateRunningCount( count )
    {
        if ( this._destroyed || !this._countLabel ) {
            return;
        }

        let showCount = this._settings.get_boolean( SETTING_SHOW_RUNNING_COUNT );
        if ( showCount && count > 0 ) {
            this._countLabel.set_text( String( count ) );
            this._countLabel.visible = true;
        }
        else {
            this._countLabel.set_text( '' );
            this._countLabel.visible = false;
        }
    }

    _updateSearchVisibility()
    {
        if ( this._destroyed ) {
            return;
        }

        let showSearch = this._settings.get_boolean( SETTING_SHOW_SEARCH );
        this._searchItem.visible = showSearch && this._menuitems.length > 0;

        if ( !showSearch && this._searchEntry.get_text() !== '' ) {
            this._searchEntry.set_text( '' );
        }
    }

    _clearRunningChecks() {
        for ( let id of this._runningCheckIds ) {
            GLib.Source.remove( id );
        }
        this._runningCheckIds.clear();
    }

    _scheduleRunningChecks( delaysSeconds )
    {
        if ( this._destroyed ) {
            return;
        }

        this._clearRunningChecks();

        for ( let delay of delaysSeconds ) {
            let id = GLib.timeout_add_seconds( GLib.PRIORITY_DEFAULT, delay, () => {
                this._runningCheckIds.delete( id );
                this._markRunning();
                return GLib.SOURCE_REMOVE;
            } );
            this._runningCheckIds.add( id );
        }
    }

    _untrackPendingWindow( mw )
    {
        let ids = this._pendingWindows.get( mw );
        if ( !ids ) {
            return;
        }
        mw.disconnect( ids.wmClassId );
        mw.disconnect( ids.unmanagedId );
        this._pendingWindows.delete( mw );
    }

    _onWindowCreated( mw )
    {
        if ( this._destroyed || !mw ) {
            return;
        }

        if ( this._isVBoxVMWindow( mw ) ) {
            this._scheduleRunningChecks( [1] );
            return;
        }

        if ( !mw.get_wm_class() && !this._pendingWindows.has( mw ) )
        {
            let wmClassId = mw.connect( 'notify::wm-class', () => {
                this._untrackPendingWindow( mw );
                if ( !this._destroyed && this._isVBoxVMWindow( mw ) ) {
                    this._scheduleRunningChecks( [1] );
                }
            } );
            let unmanagedId = mw.connect( 'unmanaged', () => {
                this._untrackPendingWindow( mw );
            } );
            this._pendingWindows.set( mw, { wmClassId, unmanagedId } );
        }
    }

    _onWindowDestroyed( mw )
    {
        if ( this._destroyed || !mw ) {
            return;
        }

        this._untrackPendingWindow( mw );

        if ( this._isVBoxVMWindow( mw ) ) {
            this._scheduleRunningChecks( [1, 4] );
        }
    }

    _updateScrollMaxHeight()
    {
        let monitor = Main.layoutManager.findMonitorForActor( this )
            ?? Main.layoutManager.primaryMonitor;
        if ( !monitor ) {
            return;
        }

        let scaleFactor = St.ThemeContext.get_for_stage( global.stage ).scale_factor || 1;
        let maxHeight = Math.max( 200, Math.floor( ( monitor.height / scaleFactor ) * 0.6 ) );
        this._vmSection.scrollView.set_style( `max-height: ${maxHeight}px;` );
    }

    _onOpenStateChanged( isOpen )
    {
        if ( this._destroyed ) {
            return;
        }

        if ( isOpen )
        {
            this._updateScrollMaxHeight();

            if ( this._populated ) {
                this._markRunning();
            }

            if ( this._focusIdleId ) {
                GLib.Source.remove( this._focusIdleId );
                this._focusIdleId = null;
            }
            if ( this._searchItem.visible )
            {
                this._focusIdleId = GLib.idle_add( GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._focusIdleId = null;
                    if ( !this._destroyed && this.menu.isOpen && this._searchItem.visible ) {
                        this._searchEntry.grab_key_focus();
                    }
                    return GLib.SOURCE_REMOVE;
                } );
            }
        }
        else
        {
            if ( this._focusIdleId ) {
                GLib.Source.remove( this._focusIdleId );
                this._focusIdleId = null;
            }
            if ( this._searchEntry.get_text() !== '' ) {
                this._searchEntry.set_text( '' );
            }
            this._vmSection.resetScroll();
        }
    }

    _onSearchChanged() {
        let hasText = this._searchEntry.get_text().length > 0;
        this._searchClearIcon.visible = hasText;
        this._filterVMs();
    }

    _onSearchKeyPress( event )
    {
        let symbol = event.get_key_symbol();

        if ( symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter ) {
            let firstVisible = this._menuitems.find( item => item.visible && !item._inaccessible );
            if ( firstVisible ) {
                firstVisible.activate( event );
                return Clutter.EVENT_STOP;
            }
        }
        else if ( symbol === Clutter.KEY_Down ) {
            let firstVisible = this._menuitems.find( item => item.visible && !item._inaccessible );
            if ( firstVisible ) {
                firstVisible.grab_key_focus();
                return Clutter.EVENT_STOP;
            }
        }
        else if ( symbol === Clutter.KEY_Escape && this._searchEntry.get_text() !== '' ) {
            this._searchEntry.set_text( '' );
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _filterVMs()
    {
        let query = this._searchEntry.get_text().trim().toLowerCase();
        let visibleCount = 0;

        for ( let i = 0; i < this._menuitems.length; i++ )
        {
            let item = this._menuitems[i];
            let match = query === '' || item._vmname.toLowerCase().includes( query );
            item.visible = match;
            if ( match ) {
                visibleCount++;
            }
        }

        if ( this._noMatchItem ) {
            this._noMatchItem.visible = this._menuitems.length > 0 && visibleCount === 0;
        }

        this._vmSection.resetScroll();
    }

    _isCancelledError( err ) {
        return Boolean( err?.matches?.( Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED ) );
    }

    _execCommand( argv, cancellable = this._cancellable )
    {
        return new Promise( ( resolve, reject ) => {
            if ( cancellable?.is_cancelled() ) {
                reject( new Gio.IOErrorEnum( {
                    code: Gio.IOErrorEnum.CANCELLED,
                    message: 'Operation was cancelled'
                } ) );
                return;
            }

            let proc;
            try {
                this._log( 'Run \'' + argv.join( ' ' ) + '\'' );
                proc = Gio.Subprocess.new(
                    argv,
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
                );
            }
            catch ( err ) {
                reject( err );
                return;
            }

            proc.communicate_utf8_async( null, cancellable, ( p, res ) => {
                try {
                    let [, stdout, stderr] = p.communicate_utf8_finish( res );
                    if ( !p.get_successful() ) {
                        let msg = stderr?.trim() || `Command exited with status ${p.get_exit_status()}`;
                        reject( new Error( msg ) );
                        return;
                    }
                    resolve( stdout ?? '' );
                }
                catch ( err ) {
                    if ( this._isCancelledError( err ) ) {
                        p.force_exit();
                    }
                    reject( err );
                }
            } );
        } );
    }

    _spawnAsync( argv )
    {
        try {
            this._log( 'Spawn \'' + argv.join( ' ' ) + '\'' );
            Gio.Subprocess.new( argv, Gio.SubprocessFlags.NONE );
        }
        catch ( err ) {
            this._log( err );
            Main.notifyError( TEXT_VBOXAPP, err.message );
        }
    }

    _startVbox() {
        this._spawnAsync( ['virtualbox'] );
    }

    async _startVM( name, id )
    {
        try
        {
            if ( await this._isVMRunning( id ) ) {
                if ( !this._destroyed ) {
                    this._activateWindow( name );
                }
            }
            else if ( !this._destroyed ) {
                this._spawnAsync( ['vboxmanage', 'startvm', id] );
                if ( this._settings.get_boolean( SETTING_SHOW_RUNNING_COUNT ) ) {
                    this._scheduleRunningChecks( [2, 5] );
                }
            }
        }
        catch ( err ) {
            if ( this._isCancelledError( err ) ) {
                return;
            }
            this._log( err );
            Main.notifyError( TEXT_VBOXAPP, err.message );
        }
    }

    _toggleSort( state ) {
        this._settings.set_boolean( SETTING_SORT, state );
        this._populateMenu();
    }

    _toggleSearch( state )
    {
        this._settings.set_boolean( SETTING_SHOW_SEARCH, state );
        this._updateSearchVisibility();
        if ( state && this.menu.isOpen && this._searchItem.visible ) {
            this._searchEntry.grab_key_focus();
        }
    }

    _toggleRunningCount( state )
    {
        this._settings.set_boolean( SETTING_SHOW_RUNNING_COUNT, state );
        this._syncRunningCountTracking();
        if ( state ) {
            this._markRunning();
        }
    }

    _parseVMList( vms )
    {
        let res = [];
        if ( !vms ) {
            return res;
        }

        let lines = vms.toString().split( /\r?\n/ );
        for ( let i = 0; i < lines.length; i++ )
        {
            let line = lines[i].trim();
            if ( line === '' ) {
                continue;
            }

            let match = VM_LINE_REGEX.exec( line );
            if ( !match ) {
                this._log( 'Skip unparsed line: ' + line );
                continue;
            }

            let name = match[1];
            let id = match[2];
            let inaccessible = name === INACCESSIBLE_NAME;

            this._log( 'Machine name: ' + name + ', ID: ' + id );

            res.push( { name: name, id: id, inaccessible: inaccessible } );
        }
        return res;
    }

    _showStatusMessage( text )
    {
        this._menuitems = [];
        this._noMatchItem = null;
        this._vmSection.removeAll();
        this._vmSection.addMenuItem( new PopupMenu.PopupMenuItem( text, {
            reactive: false,
            can_focus: false
        } ) );
        this._updateSearchVisibility();
    }

    async _populateMenu()
    {
        if ( this._destroyed ) {
            return;
        }

        this._populateCancellable?.cancel();
        let cancellable = new Gio.Cancellable();
        this._populateCancellable = cancellable;

        let sort = this._settings.get_boolean( SETTING_SORT );
        let argv = sort
            ? ['vboxmanage', 'list', '-s', 'vms']
            : ['vboxmanage', 'list', 'vms'];

        let vms;
        try {
            vms = await this._execCommand( argv, cancellable );
        }
        catch ( err )
        {
            if ( !this._isCancelledError( err ) )
            {
                this._log( err );
                let notFound = Boolean(
                    err?.matches?.( GLib.SpawnError, GLib.SpawnError.NOENT )
                    || err?.matches?.( Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND )
                );
                this._showStatusMessage( notFound
                    ? _( 'VirtualBox not found' )
                    : _( 'Failed to load virtual machines' )
                );
                this._updateRunningCount( 0 );
                Main.notifyError( TEXT_VBOXAPP, err.message );
            }
            return;
        }
        finally {
            if ( this._populateCancellable === cancellable ) {
                this._populateCancellable = null;
            }
        }

        if ( this._destroyed || cancellable.is_cancelled() ) {
            return;
        }

        this._menuitems = [];
        this._vmSection.removeAll();

        let machines = this._parseVMList( vms );

        if ( machines.length !== 0 )
        {
            for ( let i = 0; i < machines.length; i++ )
            {
                let name = machines[i].name;
                let id = machines[i].id;
                let inaccessible = machines[i].inaccessible;

                let menuitem = inaccessible
                    ? new PopupMenu.PopupMenuItem( name, { reactive: false, can_focus: false } )
                    : new PopupMenu.PopupMenuItem( name );
                menuitem._vmid = id;
                menuitem._vmname = name;
                menuitem._inaccessible = inaccessible;

                if ( !inaccessible ) {
                    menuitem.connect( 'activate', () => this._startVM( name, id ) );
                    menuitem.connect( 'key-focus-in', () => {
                        ensureActorVisibleInScrollView( this._vmSection.scrollView, menuitem );
                    } );
                }

                this._vmSection.addMenuItem( menuitem );
                this._menuitems.push( menuitem );
            }

            this._noMatchItem = new PopupMenu.PopupMenuItem( _( 'No matching VMs' ), {
                reactive: false,
                can_focus: false
            } );
            this._noMatchItem.visible = false;
            this._vmSection.addMenuItem( this._noMatchItem );
        }
        else {
            this._noMatchItem = null;
            this._vmSection.addMenuItem( new PopupMenu.PopupMenuItem( _( 'No virtual machines' ), {
                reactive: false,
                can_focus: false
            } ) );
        }

        this._updateSearchVisibility();
        this._sortItem.setToggleState( sort );
        this._searchToggleItem.setToggleState( this._settings.get_boolean( SETTING_SHOW_SEARCH ) );
        this._runningCountToggleItem.setToggleState( this._settings.get_boolean( SETTING_SHOW_RUNNING_COUNT ) );
        this._filterVMs();

        this._populated = true;

        if ( this.menu.isOpen || this._settings.get_boolean( SETTING_SHOW_RUNNING_COUNT ) ) {
            this._markRunning();
        }
    }

    _log( text ) {
        if ( DEBUG ) {
            console.debug( TEXT_LOGID, text );
        }
    }

    async _isVMRunning( id ) {
        let runningIds = await this._getRunningVMIds();
        return runningIds.has( id );
    }

    async _getRunningVMIds( cancellable = this._cancellable ) {
        let vms = await this._execCommand( ['vboxmanage', 'list', 'runningvms'], cancellable );
        return new Set( this._parseVMList( vms ).map( m => m.id ) );
    }

    async _markRunning()
    {
        if ( this._destroyed ) {
            return;
        }

        this._markRunningCancellable?.cancel();
        let cancellable = new Gio.Cancellable();
        this._markRunningCancellable = cancellable;

        let runningIds;
        try {
            runningIds = await this._getRunningVMIds( cancellable );
        }
        catch ( err ) {
            if ( !this._isCancelledError( err ) ) {
                this._log( err );
            }
            return;
        }
        finally {
            if ( this._markRunningCancellable === cancellable ) {
                this._markRunningCancellable = null;
            }
        }

        if ( this._destroyed || cancellable.is_cancelled() ) {
            return;
        }

        this._updateRunningCount( runningIds.size );

        for ( let i = 0; i < this._menuitems.length; i++ )
        {
            let item = this._menuitems[i];
            if ( item._inaccessible ) {
                continue;
            }
            let running = runningIds.has( item._vmid );
            item.setOrnament( running ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE );
        }
    }

    _isVBoxVMWindow( mw )
    {
        if ( !mw ) {
            return false;
        }

        let wmClass = ( mw.get_wm_class() || '' ).toLowerCase();
        if ( wmClass === 'virtualbox manager' ) {
            return false;
        }

        if ( wmClass ) {
            return wmClass.includes( 'virtualbox' );
        }

        let title = mw.get_title();
        return Boolean( title && title.toLowerCase().includes( 'virtualbox' ) );
    }

    _matchesVMTitle( title, name )
    {
        if ( !title || !title.startsWith( name ) ) {
            return false;
        }
        let rest = title.slice( name.length );
        return /^(\s*:\s*\d+)?\s*(\[|-\s*Oracle\b)/i.test( rest );
    }

    _activateWindow( name )
    {
        let actors = global.get_window_actors();
        for ( let i = 0; i < actors.length; i++ )
        {
            let mw = actors[i]?.metaWindow;
            if ( !this._isVBoxVMWindow( mw ) ) {
                continue;
            }

            let title = mw.get_title();
            if ( this._matchesVMTitle( title, name ) ) {
                this._log( 'activate window: ' + title );
                Main.activateWindow( mw );
                return;
            }
        }
    }
}

export default class VBoxApplet extends Extension
{
    enable() {
        this._vboxapplet = new VBoxAppletBtn( this.path, this.getSettings() );
        Main.panel.addToStatusArea( this.uuid, this._vboxapplet );
    }

    disable() {
        this._vboxapplet.destroy();
        this._vboxapplet = null;
    }
}
